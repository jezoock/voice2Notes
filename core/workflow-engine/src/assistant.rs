//! Assistant vocal conversationnel Phase 2 interrogeant le dépôt Git Markdown
//! via Tool Calling FreeLLMAPI ou déclenchant directement un workflow embarqué.

use crate::executor::{extract_pending_tasks, TriggerContext, WorkflowExecutor};
use crate::schema::WorkflowError;
use crate::storage::{list_workflows, match_voice_trigger};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use voice2notes_git_vault::{GitVault, SearchQuery};
use voice2notes_llm_client::{
    ChatCompletionRequest, ChatMessage, EndpointSource, FreeLlmRouter, ToolChoice, ToolDefinition,
};

const ASSISTANT_SYSTEM_PROMPT: &str = r#"Tu es l'assistant vocal personnel de voice2Notes.
Tu réponds en français, de manière claire, factuelle et concise (adaptée à la lecture vocale TTS).
Utilise les outils en lecture seule (`list_tree`, `search_notes`, `read_note`, `list_pending_tasks`)
pour retrouver les informations exactes dans le dépôt Git Markdown de l'utilisateur avant de répondre.
Ne devine jamais une information absente des notes."#;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssistantReply {
    pub answer_text: String,
    pub spoken_summary: String,
    pub source_endpoint: Option<EndpointSource>,
    pub routed_via: Option<String>,
    pub referenced_paths: Vec<String>,
    pub triggered_workflow_id: Option<String>,
}

pub struct VoiceAssistant<'a> {
    vault: &'a GitVault,
    router: &'a FreeLlmRouter,
    model: String,
}

impl<'a> VoiceAssistant<'a> {
    pub fn new(vault: &'a GitVault, router: &'a FreeLlmRouter, model: impl Into<String>) -> Self {
        Self {
            vault,
            router,
            model: model.into(),
        }
    }

    /// Répond à une question vocale/texte :
    /// 1. Si un workflow actif correspond au motif vocal, l'exécute immédiatement.
    /// 2. Sinon interroge le dépôt Git Markdown via Tool Calling FreeLLMAPI.
    pub async fn ask(&self, question: &str) -> Result<AssistantReply, WorkflowError> {
        let workflows = list_workflows(self.vault)?;
        if let Some(matched) = match_voice_trigger(&workflows, question) {
            let executor = WorkflowExecutor::new(self.vault, self.router);
            let report = executor
                .run(
                    matched,
                    &TriggerContext {
                        input: question.to_string(),
                        theme: None,
                        note_path: None,
                    },
                )
                .await?;
            let answer_text = if !report.spoken_responses.is_empty() {
                report.spoken_responses.join("\n")
            } else if let Some(last) = report.steps.last() {
                last.output.clone()
            } else {
                report
                    .error
                    .unwrap_or_else(|| "Workflow exécuté.".to_string())
            };
            return Ok(AssistantReply {
                spoken_summary: answer_text.clone(),
                answer_text,
                source_endpoint: None,
                routed_via: None,
                referenced_paths: Vec::new(),
                triggered_workflow_id: Some(matched.id.clone()),
            });
        }

        let tools = assistant_tools();
        let mut messages = vec![
            ChatMessage::system(ASSISTANT_SYSTEM_PROMPT),
            ChatMessage::user(question),
        ];
        let mut referenced_paths = Vec::new();

        for _ in 0..=4 {
            let req = ChatCompletionRequest::new(self.model.clone(), messages.clone())
                .with_temperature(0.2)
                .with_tools(tools.clone(), Some(ToolChoice::Auto));
            let routed = self.router.chat_completions(&req).await?;
            let Some(choice) = routed.response.choices.first() else {
                break;
            };
            let assistant_msg = choice.message.clone();
            if let Some(calls) = assistant_msg.tool_calls.clone().filter(|tc| !tc.is_empty()) {
                messages.push(assistant_msg);
                for call in calls {
                    let output = execute_assistant_tool(
                        self.vault,
                        &call.function.name,
                        &call.function.arguments,
                        &mut referenced_paths,
                    );
                    messages.push(ChatMessage::tool_result(call.id, output));
                }
                continue;
            }

            let answer = assistant_msg.content.unwrap_or_default().trim().to_string();
            let spoken_summary = shorten_for_tts(&answer, 320);
            referenced_paths.sort();
            referenced_paths.dedup();
            return Ok(AssistantReply {
                answer_text: answer,
                spoken_summary,
                source_endpoint: Some(routed.source),
                routed_via: routed.routed_via,
                referenced_paths,
                triggered_workflow_id: None,
            });
        }

        Err(WorkflowError::ExecutionFailed {
            step_id: "assistant".to_string(),
            message: "aucune réponse produite par le modèle".to_string(),
        })
    }
}

fn assistant_tools() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition::function(
            "list_tree",
            "Liste les dossiers et notes Markdown du dépôt Git.",
            json!({ "type": "object", "properties": {} }),
        ),
        ToolDefinition::function(
            "search_notes",
            "Recherche des notes par texte, thème ou tag.",
            json!({
                "type": "object",
                "properties": {
                    "text": { "type": "string" },
                    "theme": { "type": "string" },
                    "tag": { "type": "string" }
                }
            }),
        ),
        ToolDefinition::function(
            "read_note",
            "Lit le contenu d'une note Markdown.",
            json!({
                "type": "object",
                "properties": { "relative_path": { "type": "string" } },
                "required": ["relative_path"]
            }),
        ),
        ToolDefinition::function(
            "list_pending_tasks",
            "Liste toutes les tâches non cochées (- [ ]) dans le dépôt ou un thème.",
            json!({
                "type": "object",
                "properties": { "theme": { "type": "string" } }
            }),
        ),
    ]
}

fn execute_assistant_tool(
    vault: &GitVault,
    name: &str,
    raw_args: &str,
    refs: &mut Vec<String>,
) -> String {
    let args: Value = serde_json::from_str(raw_args).unwrap_or_else(|_| json!({}));
    match name {
        "list_tree" => match vault.list_tree() {
            Ok(entries) => serde_json::to_string(&entries).unwrap_or_else(|_| "[]".to_string()),
            Err(e) => json!({ "error": e.to_string() }).to_string(),
        },
        "search_notes" => {
            let query = SearchQuery {
                text: args
                    .get("text")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                theme: args
                    .get("theme")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                tag: args
                    .get("tag")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                limit: 8,
            };
            match vault.search(&query) {
                Ok(hits) => {
                    for hit in &hits {
                        refs.push(hit.relative_path.clone());
                    }
                    serde_json::to_string(&hits).unwrap_or_else(|_| "[]".to_string())
                }
                Err(e) => json!({ "error": e.to_string() }).to_string(),
            }
        }
        "read_note" => {
            let path = args
                .get("relative_path")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match vault.read_note(path) {
                Ok(doc) => {
                    refs.push(doc.relative_path.clone());
                    serde_json::to_string(&doc).unwrap_or_else(|_| "{}".to_string())
                }
                Err(e) => json!({ "error": e.to_string() }).to_string(),
            }
        }
        "list_pending_tasks" => {
            let theme = args.get("theme").and_then(Value::as_str);
            match extract_pending_tasks(vault, theme) {
                Ok(tasks) => serde_json::to_string(&tasks).unwrap_or_else(|_| "[]".to_string()),
                Err(e) => json!({ "error": e.to_string() }).to_string(),
            }
        }
        other => json!({ "error": format!("outil inconnu : {other}") }).to_string(),
    }
}

fn shorten_for_tts(text: &str, max_chars: usize) -> String {
    let cleaned = text.replace('#', "").replace('*', "").replace('`', "");
    if cleaned.chars().count() <= max_chars {
        cleaned
    } else {
        let prefix: String = cleaned.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{prefix}…")
    }
}
