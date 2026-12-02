//! Agent IA de nettoyage et de classement automatique des notes vocales.
//!
//! Interroge le dépôt [`GitVault`] en lecture seule via les outils OpenAI
//! *Tool Calling* sur [`FreeLlmRouter`] (`PrimaryLocal` téléphone → `BackupServer`),
//! produit une [`ClassificationProposal`] structurée pour validation humaine, ou
//! bascule en mode hors-ligne vers `_inbox/`.

use crate::proposal::{validate_proposal, ClassificationProposal, OrganizerError};
use crate::voice_session::DictationSession;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use voice2notes_git_vault::{GitVault, SearchQuery, VaultEntryKind};
use voice2notes_llm_client::{
    ChatCompletionRequest, ChatMessage, FreeLlmRouter, LlmError, ToolChoice, ToolDefinition,
};

const MAX_READ_NOTE_CHARS: usize = 4_000;
const SYSTEM_PROMPT: &str = r##"Tu es l'assistant d'organisation de notes Markdown de voice2Notes.
Ta mission :
1. Nettoyer la transcription vocale (supprimer hésitations orales, répétitions, faux départs) sans inventer aucune information.
2. Respecter strictement les directives vocales de l'utilisateur (ex: thème cible, nom de document demandé, section demandée).
3. Explorer le dépôt Git Markdown avec les outils fournis (`list_tree`, `search_notes`, `read_note_outline`, `read_note`) pour décider s'il faut créer un dossier, créer une nouvelle note `.md`, ajouter à une note existante ou insérer sous une section existante.
4. Répondre UNIQUEMENT par un objet JSON valide respectant exactement ce schéma :
{
  "summary": "Résumé court (1 phrase) de ce qui a été retenu",
  "target_theme": "Nom du thème principal ou null",
  "cleaned_markdown": "Contenu Markdown propre retenu",
  "operations": [
    { "op": "create_dir", "relative_path": "Theme-A" },
    { "op": "create_doc", "relative_path": "Theme-A/ma-note.md", "title": "Titre", "content_markdown": "# Titre\n\n...", "tags": ["tag1"] },
    { "op": "append_to_doc", "relative_path": "Theme-A/existante.md", "markdown_chunk": "- Nouvelle info" },
    { "op": "insert_under_heading", "relative_path": "Theme-A/existante.md", "heading": "Nom section", "markdown_chunk": "- Nouvelle info" },
    { "op": "update_frontmatter_tags", "relative_path": "Theme-A/existante.md", "add_tags": ["tag2"] }
  ]
}
N'utilise jamais `..`, de chemin absolu, ni `.git`."##;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentConfig {
    /// Stratégie ou modèle FreeLLMAPI (défaut : `auto:smart`).
    pub model: String,
    /// Nombre maximal d'itérations Tool Calling avant arrêt forcé.
    pub max_tool_turns: usize,
    pub temperature: f32,
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            model: "auto:smart".to_string(),
            max_tool_turns: 5,
            temperature: 0.2,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum OrganizeOutcome {
    ProposalReady {
        proposal: ClassificationProposal,
    },
    QueuedInInbox {
        relative_path: String,
        reason: String,
    },
}

pub struct NoteOrganizerAgent<'a> {
    router: &'a FreeLlmRouter,
    config: AgentConfig,
}

impl<'a> NoteOrganizerAgent<'a> {
    pub fn new(router: &'a FreeLlmRouter, config: AgentConfig) -> Self {
        Self { router, config }
    }

    /// Analyse une session vocale et produit une [`ClassificationProposal`] en
    /// interrogeant `vault` via Tool Calling.
    pub async fn organize_session(
        &self,
        vault: &GitVault,
        session: &DictationSession,
    ) -> Result<ClassificationProposal, OrganizerError> {
        let raw_transcript = session.to_raw_transcript();
        if raw_transcript.trim().is_empty() {
            return Err(OrganizerError::InvalidProposal(
                "la dictée est vide".to_string(),
            ));
        }

        let user_prompt = build_user_prompt(
            &raw_transcript,
            session.primary_theme().as_deref(),
            session.requested_new_doc.as_deref(),
            session.current_target_doc.as_deref(),
        );
        self.run_agent_loop(vault, user_prompt, None).await
    }

    /// Tente d'organiser la session vocale via FreeLLMAPI (Téléphone → Backup).
    /// En cas d'indisponibilité complète ou d'épuisement global (`OfflineOrExhausted`),
    /// sauvegarde automatiquement la dictée brute dans `_inbox/` pour retraitement ultérieur.
    pub async fn organize_or_enqueue(
        &self,
        vault: &GitVault,
        session: &DictationSession,
    ) -> Result<OrganizeOutcome, OrganizerError> {
        match self.organize_session(vault, session).await {
            Ok(proposal) => Ok(OrganizeOutcome::ProposalReady { proposal }),
            Err(OrganizerError::Llm(
                LlmError::OfflineOrExhausted | LlmError::AllSourcesFailed(_),
            )) => {
                let raw = session.to_raw_transcript();
                let (inbox_path, _) = vault.save_inbox_draft(&raw, session.primary_theme())?;
                Ok(OrganizeOutcome::QueuedInInbox {
                    relative_path: inbox_path,
                    reason: "Aucune instance FreeLLMAPI joignable ou quotas épuisés".to_string(),
                })
            }
            Err(err) => Err(err),
        }
    }

    /// Analyse les brouillons en attente dans `_inbox/*.md` et génère leurs propositions
    /// de classement prêtes pour validation utilisateur.
    ///
    /// S'interrompt proprement si les instances FreeLLMAPI redeviennent indisponibles.
    pub async fn process_inbox(
        &self,
        vault: &GitVault,
    ) -> Result<Vec<ClassificationProposal>, OrganizerError> {
        let entries = match vault.list_dir(Some("_inbox")) {
            Ok(entries) => entries,
            Err(_) => return Ok(Vec::new()),
        };

        let mut proposals = Vec::new();
        for entry in entries {
            if entry.kind != VaultEntryKind::MarkdownFile {
                continue;
            }
            let doc = vault.read_note(&entry.relative_path)?;
            let theme = doc.frontmatter.as_ref().and_then(|fm| fm.theme.as_deref());
            let prompt = build_user_prompt(&doc.body, theme, None, None);

            match self
                .run_agent_loop(vault, prompt, Some(entry.relative_path.clone()))
                .await
            {
                Ok(proposal) => proposals.push(proposal),
                Err(OrganizerError::Llm(
                    LlmError::OfflineOrExhausted | LlmError::AllSourcesFailed(_),
                )) => break,
                Err(err) => {
                    tracing::warn!(
                        path = %entry.relative_path,
                        %err,
                        "échec d'analyse d'un brouillon _inbox"
                    );
                }
            }
        }

        Ok(proposals)
    }

    async fn run_agent_loop(
        &self,
        vault: &GitVault,
        user_prompt: String,
        inbox_source_path: Option<String>,
    ) -> Result<ClassificationProposal, OrganizerError> {
        let tools = vault_tool_definitions();
        let mut messages = vec![
            ChatMessage::system(SYSTEM_PROMPT),
            ChatMessage::user(user_prompt),
        ];

        for _turn in 0..=self.config.max_tool_turns {
            let req = ChatCompletionRequest::new(self.config.model.clone(), messages.clone())
                .with_temperature(self.config.temperature)
                .with_tools(tools.clone(), Some(ToolChoice::Auto));

            let routed = self.router.chat_completions(&req).await?;
            let Some(choice) = routed.response.choices.first() else {
                return Err(OrganizerError::InvalidProposal(
                    "réponse LLM vide (aucun choix retourné)".to_string(),
                ));
            };

            let assistant_msg = choice.message.clone();
            if let Some(tool_calls) = assistant_msg.tool_calls.clone().filter(|tc| !tc.is_empty()) {
                messages.push(assistant_msg);
                for call in tool_calls {
                    let tool_output =
                        execute_vault_tool(vault, &call.function.name, &call.function.arguments);
                    messages.push(ChatMessage::tool_result(call.id, tool_output));
                }
                continue;
            }

            let content = assistant_msg.content.unwrap_or_default();
            let json_str = extract_json_object(&content).ok_or_else(|| {
                OrganizerError::InvalidProposal(format!(
                    "impossible d'extraire un objet JSON de la réponse LLM : {content}"
                ))
            })?;

            let mut proposal: ClassificationProposal =
                serde_json::from_str(json_str).map_err(|err| {
                    OrganizerError::InvalidProposal(format!("JSON de proposition invalide : {err}"))
                })?;
            proposal.source_endpoint = Some(routed.source);
            proposal.routed_via = routed.routed_via;
            proposal.inbox_source_path = inbox_source_path;

            validate_proposal(&proposal)?;
            return Ok(proposal);
        }

        Err(OrganizerError::MaxToolTurnsExceeded(
            self.config.max_tool_turns,
        ))
    }
}

fn build_user_prompt(
    raw_transcript: &str,
    theme_hint: Option<&str>,
    requested_new_doc: Option<&str>,
    target_doc_hint: Option<&str>,
) -> String {
    let mut prompt = String::from("Voici une prise de note vocale à nettoyer et organiser.\n");
    if let Some(theme) = theme_hint {
        prompt.push_str(&format!("- Directive thème cible : {theme}\n"));
    }
    if let Some(new_doc) = requested_new_doc {
        prompt.push_str(&format!("- Nouveau document demandé : {new_doc}\n"));
    }
    if let Some(doc) = target_doc_hint {
        prompt.push_str(&format!("- Document existant ciblé : {doc}\n"));
    }
    prompt.push_str("\nTranscription brute :\n");
    prompt.push_str(raw_transcript);
    prompt
}

fn vault_tool_definitions() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition::function(
            "list_tree",
            "Liste les dossiers et fichiers Markdown existants dans le dépôt Git (optionnellement filtrés par préfixe de chemin).",
            json!({
                "type": "object",
                "properties": {
                    "prefix": { "type": "string", "description": "Préfixe de dossier optionnel (ex: Theme-A)" }
                }
            }),
        ),
        ToolDefinition::function(
            "search_notes",
            "Recherche des notes Markdown existantes par mots-clés, thème ou tag.",
            json!({
                "type": "object",
                "properties": {
                    "text": { "type": "string" },
                    "theme": { "type": "string" },
                    "tag": { "type": "string" },
                    "limit": { "type": "integer" }
                }
            }),
        ),
        ToolDefinition::function(
            "read_note_outline",
            "Lit uniquement les métadonnées (titre, thème, tags) et les titres de sections H1-H6 d'une note.",
            json!({
                "type": "object",
                "properties": {
                    "relative_path": { "type": "string" }
                },
                "required": ["relative_path"]
            }),
        ),
        ToolDefinition::function(
            "read_note",
            "Lit le contenu d'une note Markdown existante (tronqué pour économiser les tokens).",
            json!({
                "type": "object",
                "properties": {
                    "relative_path": { "type": "string" }
                },
                "required": ["relative_path"]
            }),
        ),
    ]
}

fn execute_vault_tool(vault: &GitVault, name: &str, raw_args: &str) -> String {
    let args: Value = serde_json::from_str(raw_args).unwrap_or_else(|_| json!({}));

    match name {
        "list_tree" => {
            let prefix = args
                .get("prefix")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty());

            match vault.list_tree() {
                Ok(entries) => {
                    let filtered: Vec<_> = entries
                        .into_iter()
                        .filter(|e| !e.relative_path.starts_with("_inbox"))
                        .filter(|e| match &prefix {
                            Some(p) => e.relative_path.to_lowercase().starts_with(p),
                            None => true,
                        })
                        .collect();
                    serde_json::to_string(&filtered).unwrap_or_else(|_| "[]".to_string())
                }
                Err(err) => json!({ "error": err.to_string() }).to_string(),
            }
        }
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
                limit: args
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|n| n.min(20) as usize)
                    .unwrap_or(10),
            };
            match vault.search(&query) {
                Ok(hits) => serde_json::to_string(&hits).unwrap_or_else(|_| "[]".to_string()),
                Err(err) => json!({ "error": err.to_string() }).to_string(),
            }
        }
        "read_note_outline" => {
            let path = args
                .get("relative_path")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match vault.read_note_outline(path) {
                Ok(outline) => serde_json::to_string(&outline).unwrap_or_else(|_| "{}".to_string()),
                Err(err) => json!({ "error": err.to_string() }).to_string(),
            }
        }
        "read_note" => {
            let path = args
                .get("relative_path")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match vault.read_note(path) {
                Ok(mut doc) => {
                    if doc.body.chars().count() > MAX_READ_NOTE_CHARS {
                        let truncated: String =
                            doc.body.chars().take(MAX_READ_NOTE_CHARS).collect();
                        doc.body = format!("{truncated}\n…[tronqué]");
                    }
                    serde_json::to_string(&doc).unwrap_or_else(|_| "{}".to_string())
                }
                Err(err) => json!({ "error": err.to_string() }).to_string(),
            }
        }
        other => json!({ "error": format!("outil inconnu : {other}") }).to_string(),
    }
}

/// Extrait le bloc JSON racine même si le fournisseur LLM l'entoure d'un bloc Markdown ```json.
pub fn extract_json_object(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let stripped = if let Some(rest) = trimmed.strip_prefix("```json") {
        rest.trim_end().strip_suffix("```").unwrap_or(rest).trim()
    } else if let Some(rest) = trimmed.strip_prefix("```") {
        rest.trim_end().strip_suffix("```").unwrap_or(rest).trim()
    } else {
        trimmed
    };

    let start = stripped.find('{')?;
    let end = stripped.rfind('}')?;
    if end >= start {
        Some(&stripped[start..=end])
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_json_from_markdown_code_fence() {
        let wrapped =
            "Voici le classement :\n```json\n{\"summary\":\"Test\",\"operations\":[]}\n```";
        assert_eq!(
            extract_json_object(wrapped),
            Some("{\"summary\":\"Test\",\"operations\":[]}")
        );
    }
}
