//! Exécuteur asynchrone ultra-léger de workflows DAG JSON sur téléphone et desktop.

use crate::schema::{topological_order, ActionKind, WorkflowDefinition, WorkflowError};
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;
use voice2notes_git_vault::{GitVault, SearchQuery, VaultEntryKind};
use voice2notes_llm_client::{ChatCompletionRequest, ChatMessage, FreeLlmRouter};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TriggerContext {
    pub input: String,
    pub theme: Option<String>,
    pub note_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StepExecutionResult {
    pub step_id: String,
    pub output: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NotificationEffect {
    pub title: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkflowRunReport {
    pub workflow_id: String,
    pub workflow_name: String,
    pub succeeded: bool,
    pub steps: Vec<StepExecutionResult>,
    pub spoken_responses: Vec<String>,
    pub notifications: Vec<NotificationEffect>,
    pub error: Option<String>,
}

/// Extrait toutes les tâches non cochées (`- [ ] ...`) des notes Markdown du dépôt.
pub fn extract_pending_tasks(
    vault: &GitVault,
    theme_filter: Option<&str>,
) -> Result<Vec<String>, WorkflowError> {
    let entries = vault.list_tree()?;
    let filter_lower = theme_filter.map(|t| t.trim().to_lowercase());
    let mut tasks = Vec::new();

    for entry in entries {
        if entry.kind != VaultEntryKind::MarkdownFile || entry.relative_path.starts_with("_inbox/")
        {
            continue;
        }
        if let Some(ref f) = filter_lower {
            if !entry.relative_path.to_lowercase().starts_with(f) {
                continue;
            }
        }
        if let Ok(doc) = vault.read_note(&entry.relative_path) {
            for line in doc.body.lines() {
                let trimmed = line.trim();
                if let Some(rest) = trimmed.strip_prefix("- [ ] ") {
                    tasks.push(format!("[{}] {}", entry.relative_path, rest.trim()));
                }
            }
        }
    }
    Ok(tasks)
}

pub struct WorkflowExecutor<'a> {
    vault: &'a GitVault,
    router: &'a FreeLlmRouter,
    http: Client,
}

impl<'a> WorkflowExecutor<'a> {
    pub fn new(vault: &'a GitVault, router: &'a FreeLlmRouter) -> Self {
        let http = Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .expect("reqwest client");
        Self {
            vault,
            router,
            http,
        }
    }

    pub async fn run(
        &self,
        workflow: &WorkflowDefinition,
        trigger: &TriggerContext,
    ) -> Result<WorkflowRunReport, WorkflowError> {
        let order = topological_order(workflow)?;
        let step_by_id: HashMap<&str, _> =
            workflow.steps.iter().map(|s| (s.id.as_str(), s)).collect();

        let mut vars: HashMap<String, String> = HashMap::new();
        vars.insert("trigger.input".to_string(), trigger.input.clone());
        vars.insert(
            "trigger.theme".to_string(),
            trigger.theme.clone().unwrap_or_default(),
        );
        vars.insert(
            "trigger.note_path".to_string(),
            trigger.note_path.clone().unwrap_or_default(),
        );

        let mut step_results = Vec::with_capacity(order.len());
        let mut spoken_responses = Vec::new();
        let mut notifications = Vec::new();

        for step_id in order {
            let step = step_by_id[step_id.as_str()];
            let output = match self
                .execute_action(
                    &step.id,
                    &step.action,
                    &vars,
                    &mut spoken_responses,
                    &mut notifications,
                )
                .await
            {
                Ok(out) => out,
                Err(err) => {
                    return Ok(WorkflowRunReport {
                        workflow_id: workflow.id.clone(),
                        workflow_name: workflow.name.clone(),
                        succeeded: false,
                        steps: step_results,
                        spoken_responses,
                        notifications,
                        error: Some(err.to_string()),
                    });
                }
            };

            vars.insert(format!("{step_id}.output"), output.clone());
            step_results.push(StepExecutionResult { step_id, output });
        }

        Ok(WorkflowRunReport {
            workflow_id: workflow.id.clone(),
            workflow_name: workflow.name.clone(),
            succeeded: true,
            steps: step_results,
            spoken_responses,
            notifications,
            error: None,
        })
    }

    async fn execute_action(
        &self,
        step_id: &str,
        action: &ActionKind,
        vars: &HashMap<String, String>,
        spoken: &mut Vec<String>,
        notifications: &mut Vec<NotificationEffect>,
    ) -> Result<String, WorkflowError> {
        match action {
            ActionKind::SearchVault {
                query_template,
                theme_filter,
            } => {
                let q = render_template(query_template, vars);
                let hits = self.vault.search(&SearchQuery {
                    text: if q.trim().is_empty() { None } else { Some(q) },
                    theme: theme_filter.clone(),
                    tag: None,
                    limit: 10,
                })?;
                if hits.is_empty() {
                    return Ok("Aucune note correspondante.".to_string());
                }
                let formatted = hits
                    .into_iter()
                    .map(|h| format!("- {} ({}) : {}", h.title, h.relative_path, h.snippet))
                    .collect::<Vec<_>>()
                    .join("\n");
                Ok(formatted)
            }
            ActionKind::ListPendingTasks { theme_filter } => {
                let tasks = extract_pending_tasks(self.vault, theme_filter.as_deref())?;
                if tasks.is_empty() {
                    Ok("Aucune tâche ouverte.".to_string())
                } else {
                    Ok(tasks.join("\n"))
                }
            }
            ActionKind::AppendNote {
                relative_path,
                template,
            } => {
                let path = render_template(relative_path, vars);
                let content = render_template(template, vars);
                if self.vault.read_note(&path).is_ok() {
                    self.vault.append_to_note(
                        &path,
                        &content,
                        Some(&format!("workflow({step_id}): ajoute dans {path}")),
                    )?;
                } else {
                    self.vault.create_note(
                        &path,
                        None,
                        &content,
                        Some(&format!("workflow({step_id}): crée {path}")),
                    )?;
                }
                Ok(format!("Écrit dans {path}"))
            }
            ActionKind::LlmPrompt {
                model,
                system_prompt,
                prompt_template,
            } => {
                let rendered_prompt = render_template(prompt_template, vars);
                let mut messages = Vec::new();
                if let Some(sys) = system_prompt {
                    messages.push(ChatMessage::system(render_template(sys, vars)));
                }
                messages.push(ChatMessage::user(rendered_prompt));
                let req = ChatCompletionRequest::new(model.clone(), messages).with_temperature(0.3);
                let resp = self.router.chat_completions(&req).await?;
                let text = resp
                    .response
                    .choices
                    .first()
                    .and_then(|c| c.message.content.clone())
                    .unwrap_or_default();
                Ok(text)
            }
            ActionKind::SpeakTts { text_template } => {
                let text = render_template(text_template, vars);
                spoken.push(text.clone());
                Ok(text)
            }
            ActionKind::AndroidNotify {
                title,
                body_template,
            } => {
                let rendered_title = render_template(title, vars);
                let rendered_body = render_template(body_template, vars);
                notifications.push(NotificationEffect {
                    title: rendered_title.clone(),
                    body: rendered_body.clone(),
                });
                Ok(format!("{rendered_title}: {rendered_body}"))
            }
            ActionKind::HttpWebhook {
                url,
                method,
                body_template,
                headers,
            } => {
                let rendered_url = render_template(url, vars);
                let http_method = Method::from_bytes(method.trim().to_uppercase().as_bytes())
                    .map_err(|e| WorkflowError::ExecutionFailed {
                        step_id: step_id.to_string(),
                        message: format!("méthode HTTP invalide : {e}"),
                    })?;
                let mut req = self.http.request(http_method, rendered_url);
                for (k, v) in headers {
                    req = req.header(k, render_template(v, vars));
                }
                if let Some(tpl) = body_template {
                    let body = render_template(tpl, vars);
                    req = req.header("Content-Type", "application/json").body(body);
                }
                let resp = req
                    .send()
                    .await
                    .map_err(|e| WorkflowError::ExecutionFailed {
                        step_id: step_id.to_string(),
                        message: format!("erreur Webhook : {e}"),
                    })?;
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                if !status.is_success() {
                    return Err(WorkflowError::ExecutionFailed {
                        step_id: step_id.to_string(),
                        message: format!("Webhook HTTP {} : {text}", status.as_u16()),
                    });
                }
                Ok(text)
            }
        }
    }
}

/// Remplace les expressions `{{cle}}` par leur valeur issue du contexte d'exécution.
pub fn render_template(template: &str, vars: &HashMap<String, String>) -> String {
    let mut out = template.to_string();
    for (key, value) in vars {
        let placeholder = format!("{{{{{key}}}}}");
        if out.contains(&placeholder) {
            out = out.replace(&placeholder, value);
        }
    }
    out
}
