use crate::state::{AppConfig, AppState};
use serde::Serialize;
use tauri::State;
use voice2notes_git_vault::{
    GitCommitSummary, NoteDocument, NoteFrontmatter, NoteSource, SearchHit, SearchQuery,
    VaultEntry, VaultEntryKind,
};
use voice2notes_llm_client::{
    ExternalLlmSource, InstanceDiagnostic, NamedInstanceDiagnostic, RouterAvailability,
};
use voice2notes_note_organizer::{
    apply_proposal, parse_voice_utterance, preview_proposal, ApplyProposalReport,
    ClassificationProposal, DictationSession, NoteOrganizerAgent, OrganizeOutcome, ProposalPreview,
    SessionEvent, UtteranceParseResult, VoiceCommandConfig,
};

#[derive(Debug, Serialize)]
pub struct AppStatus {
    pub version: String,
    pub platform: String,
    pub vault_path: String,
    pub llm_status: RouterAvailability,
    pub llm_enabled_sources: usize,
    pub llm_ready_sources: usize,
    pub sync_mode: String,
    pub inbox_count: usize,
    pub pending_proposals_count: usize,
}

#[derive(Debug, Serialize)]
pub struct LlmProbeReport {
    pub primary: InstanceDiagnostic,
    pub backup: Option<InstanceDiagnostic>,
    pub externals: Vec<NamedInstanceDiagnostic>,
    pub availability: RouterAvailability,
}

#[derive(Debug, Serialize)]
pub struct UtteranceStepResponse {
    pub event: SessionEvent,
    pub session: DictationSession,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingProposalBundle {
    pub proposal: ClassificationProposal,
    pub preview: ProposalPreview,
}

#[derive(Debug, Serialize)]
pub struct FinishSessionResponse {
    pub outcome: OrganizeOutcome,
    pub preview: Option<ProposalPreview>,
}

#[tauri::command]
pub async fn get_app_status(state: State<'_, AppState>) -> Result<AppStatus, String> {
    let cfg = state.current_config();
    let inbox_count = state
        .open_vault()
        .ok()
        .and_then(|v| v.list_dir(Some("_inbox")).ok())
        .map(|entries| {
            entries
                .into_iter()
                .filter(|e| e.kind == VaultEntryKind::MarkdownFile)
                .count()
        })
        .unwrap_or(0);
    let pending_proposals_count = state
        .pending_proposals
        .lock()
        .expect("proposals mutex")
        .len();

    let (llm_status, llm_enabled_sources, llm_ready_sources) = match state.build_router() {
        Ok(router) => {
            let enabled_ext_ids: std::collections::HashSet<&str> = cfg
                .llm
                .external_sources
                .iter()
                .filter(|s| s.enabled && s.is_configured())
                .map(|s| s.id.as_str())
                .collect();
            let probe = router.probe_external_sources().await;
            let mut enabled_count = enabled_ext_ids.len();
            let mut ready_count = probe
                .iter()
                .filter(|e| {
                    enabled_ext_ids.contains(e.id.as_str())
                        && e.diagnostic.reachable
                        && e.diagnostic.error.is_none()
                })
                .count();

            if cfg.llm.primary_local.enabled && !cfg.llm.primary_local.base_url.trim().is_empty() {
                enabled_count += 1;
                let diag = router.probe_instance(&cfg.llm.primary_local).await;
                if diag.reachable && diag.error.is_none() {
                    ready_count += 1;
                }
            }
            if let Some(backup) = cfg
                .llm
                .backup_server
                .as_ref()
                .filter(|b| b.enabled && !b.base_url.trim().is_empty())
            {
                enabled_count += 1;
                let diag = router.probe_instance(backup).await;
                if diag.reachable && diag.error.is_none() {
                    ready_count += 1;
                }
            }

            let status = if ready_count > 0 {
                RouterAvailability::BackupServerActive
            } else {
                RouterAvailability::OfflineOrExhausted
            };
            (status, enabled_count, ready_count)
        }
        Err(_) => (RouterAvailability::OfflineOrExhausted, 0, 0),
    };

    let sync_mode = serde_json::to_value(cfg.sync.primary_mode)
        .ok()
        .and_then(|v| v.as_str().map(ToString::to_string))
        .unwrap_or_else(|| "git_remote".to_string());

    Ok(AppStatus {
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        vault_path: cfg.vault_path,
        llm_status,
        llm_enabled_sources,
        llm_ready_sources,
        sync_mode,
        inbox_count,
        pending_proposals_count,
    })
}

#[tauri::command]
pub fn get_config(state: State<'_, AppState>) -> AppConfig {
    state.current_config()
}

#[tauri::command]
pub fn save_config(
    #[allow(unused_variables)] app: tauri::AppHandle,
    state: State<'_, AppState>,
    config: AppConfig,
) -> Result<AppConfig, String> {
    #[cfg(desktop)]
    crate::apply_dictaphone_shortcut(&app, &config.desktop.dictaphone_shortcut)?;
    state.update_config(config)
}

#[tauri::command]
pub async fn probe_llm_instances(state: State<'_, AppState>) -> Result<LlmProbeReport, String> {
    let router = state.build_router()?;
    let cfg = router.config();
    let primary = router.probe_instance(&cfg.primary_local).await;
    let backup = match &cfg.backup_server {
        Some(b) => Some(router.probe_instance(b).await),
        None => None,
    };
    let externals = router.probe_external_sources().await;
    let any_external_ready = externals
        .iter()
        .any(|e| e.diagnostic.reachable && e.diagnostic.error.is_none());
    let availability = if primary.reachable && primary.error.is_none() {
        RouterAvailability::PrimaryLocalReady
    } else if backup
        .as_ref()
        .is_some_and(|b| b.reachable && b.error.is_none())
        || any_external_ready
    {
        RouterAvailability::BackupServerActive
    } else {
        RouterAvailability::OfflineOrExhausted
    };
    Ok(LlmProbeReport {
        primary,
        backup,
        externals,
        availability,
    })
}

#[tauri::command]
pub async fn probe_single_llm_source(
    state: State<'_, AppState>,
    mut source: ExternalLlmSource,
) -> Result<InstanceDiagnostic, String> {
    let router = state.build_router()?;
    source.enabled = true;
    Ok(router.probe_source(&source).await)
}

#[tauri::command]
pub fn parse_voice_utterance_preview(utterance: String, wake_word: String) -> UtteranceParseResult {
    let config = VoiceCommandConfig {
        wake_word,
        ..VoiceCommandConfig::default()
    };
    parse_voice_utterance(&utterance, &config)
}

#[tauri::command]
pub fn start_dictation_session(state: State<'_, AppState>) -> DictationSession {
    let voice_cfg = state.current_config().voice;
    let session = DictationSession::new(voice_cfg);
    let mut guard = state.active_session.lock().expect("session mutex");
    *guard = Some(session.clone());
    session
}

#[tauri::command]
pub fn feed_dictation_utterance(
    state: State<'_, AppState>,
    utterance: String,
) -> UtteranceStepResponse {
    let voice_cfg = state.current_config().voice;
    let mut guard = state.active_session.lock().expect("session mutex");
    let session = guard.get_or_insert_with(|| DictationSession::new(voice_cfg));
    let event = session.feed_utterance(&utterance);
    UtteranceStepResponse {
        event,
        session: session.clone(),
    }
}

#[tauri::command]
pub async fn finish_and_organize_session(
    state: State<'_, AppState>,
) -> Result<FinishSessionResponse, String> {
    finish_and_organize_with_audio(state, None, false, None).await
}

#[tauri::command]
pub async fn finish_and_organize_with_audio(
    state: State<'_, AppState>,
    audio_file_path: Option<String>,
    use_high_accuracy_stt: bool,
    override_text: Option<String>,
) -> Result<FinishSessionResponse, String> {
    let cfg = state.current_config();
    let vault = state.open_vault()?;
    let router = state.build_router()?;
    let captures_dir = state.captures_dir();

    let mut session = {
        let mut guard = state.active_session.lock().expect("session mutex");
        guard.take()
    }
    .unwrap_or_else(|| DictationSession::new(cfg.voice.clone()));

    if let Some(text) = override_text
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        session.apply_high_accuracy_transcript(text);
    }

    if let Some(audio_path) = audio_file_path.as_deref() {
        if use_high_accuracy_stt && cfg.voice.use_llm_transcription {
            if let Ok(bytes) = std::fs::read(audio_path) {
                if !bytes.is_empty() {
                    let (filename, mime) = infer_audio_meta(audio_path, None);
                    let mut stt_req = voice2notes_llm_client::AudioTranscriptionRequest::new(
                        bytes, filename, mime,
                    );
                    stt_req.language = Some(cfg.voice.language.clone());
                    if let Ok(stt_resp) = router.transcribe_audio(&stt_req).await {
                        session.apply_high_accuracy_transcript(&stt_resp.text);
                    }
                }
            }
        }
        // Libère le fichier audio temporaire (jamais un fichier déjà stocké dans le vault).
        let p = std::path::Path::new(audio_path);
        if is_deletable_temp_audio(p, &captures_dir, Some(vault.root())) {
            let _ = std::fs::remove_file(p);
        }
    }

    if session.segments.is_empty() {
        return Err("aucun contenu à classer dans cette capture".to_string());
    }

    let agent = NoteOrganizerAgent::new(&router, cfg.agent);

    let outcome = agent
        .organize_or_enqueue(&vault, &session)
        .await
        .map_err(|e| e.to_string())?;

    let preview = match &outcome {
        OrganizeOutcome::ProposalReady { proposal } => {
            let preview = preview_proposal(&vault, proposal).map_err(|e| e.to_string())?;
            let mut guard = state.pending_proposals.lock().expect("proposals mutex");
            guard.push(proposal.clone());
            Some(preview)
        }
        OrganizeOutcome::QueuedInInbox { .. } => None,
    };

    Ok(FinishSessionResponse { outcome, preview })
}

#[tauri::command]
pub async fn process_inbox_drafts(
    state: State<'_, AppState>,
) -> Result<Vec<PendingProposalBundle>, String> {
    let cfg = state.current_config();
    let vault = state.open_vault()?;
    let router = state.build_router()?;
    let agent = NoteOrganizerAgent::new(&router, cfg.agent);

    let generated = agent
        .process_inbox(&vault)
        .await
        .map_err(|e| e.to_string())?;

    let mut bundles = Vec::with_capacity(generated.len());
    let mut guard = state.pending_proposals.lock().expect("proposals mutex");
    for proposal in generated {
        if let Ok(preview) = preview_proposal(&vault, &proposal) {
            guard.push(proposal.clone());
            bundles.push(PendingProposalBundle { proposal, preview });
        }
    }
    Ok(bundles)
}

#[tauri::command]
pub fn list_pending_proposals(
    state: State<'_, AppState>,
) -> Result<Vec<PendingProposalBundle>, String> {
    let vault = state.open_vault()?;
    let proposals = state
        .pending_proposals
        .lock()
        .expect("proposals mutex")
        .clone();
    let mut bundles = Vec::with_capacity(proposals.len());
    for proposal in proposals {
        let preview = preview_proposal(&vault, &proposal).map_err(|e| e.to_string())?;
        bundles.push(PendingProposalBundle { proposal, preview });
    }
    Ok(bundles)
}

#[tauri::command]
pub fn preview_edited_proposal(
    state: State<'_, AppState>,
    proposal: ClassificationProposal,
) -> Result<ProposalPreview, String> {
    let vault = state.open_vault()?;
    preview_proposal(&vault, &proposal).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn approve_proposal(
    state: State<'_, AppState>,
    proposal: ClassificationProposal,
) -> Result<ApplyProposalReport, String> {
    let vault = state.open_vault()?;
    let report = apply_proposal(&vault, &proposal).map_err(|e| e.to_string())?;
    let mut guard = state.pending_proposals.lock().expect("proposals mutex");
    guard.retain(|p| p.proposal_id != proposal.proposal_id);
    Ok(report)
}

#[tauri::command]
pub fn reject_proposal(
    state: State<'_, AppState>,
    proposal_id: String,
    keep_in_inbox: bool,
) -> Result<Option<String>, String> {
    let removed = {
        let mut guard = state.pending_proposals.lock().expect("proposals mutex");
        let idx = guard.iter().position(|p| p.proposal_id == proposal_id);
        idx.map(|i| guard.remove(i))
    };

    if let (true, Some(proposal)) = (keep_in_inbox, removed) {
        if proposal.inbox_source_path.is_none() {
            let vault = state.open_vault()?;
            let (path, _) = vault
                .save_inbox_draft(&proposal.cleaned_markdown, proposal.target_theme)
                .map_err(|e| e.to_string())?;
            return Ok(Some(path));
        }
    }
    Ok(None)
}

#[tauri::command]
pub fn vault_list_dir(
    state: State<'_, AppState>,
    rel_dir: Option<String>,
) -> Result<Vec<VaultEntry>, String> {
    let vault = state.open_vault()?;
    vault
        .list_dir(rel_dir.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_list_tree(state: State<'_, AppState>) -> Result<Vec<VaultEntry>, String> {
    let vault = state.open_vault()?;
    vault.list_tree().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_create_dir(
    state: State<'_, AppState>,
    rel_dir: String,
) -> Result<Option<GitCommitSummary>, String> {
    let vault = state.open_vault()?;
    vault.create_dir(&rel_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_read_note(
    state: State<'_, AppState>,
    rel_path: String,
) -> Result<NoteDocument, String> {
    let vault = state.open_vault()?;
    vault.read_note(&rel_path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_create_note(
    state: State<'_, AppState>,
    rel_path: String,
    title: String,
    theme: Option<String>,
    tags: Vec<String>,
    body: String,
) -> Result<Option<GitCommitSummary>, String> {
    let vault = state.open_vault()?;
    let mut fm = NoteFrontmatter::new(title, theme, NoteSource::Manual);
    fm.tags = tags;
    vault
        .create_note(&rel_path, Some(&fm), &body, None)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_update_note(
    state: State<'_, AppState>,
    rel_path: String,
    frontmatter: Option<NoteFrontmatter>,
    body: String,
) -> Result<Option<GitCommitSummary>, String> {
    let vault = state.open_vault()?;
    vault
        .update_note(&rel_path, frontmatter.as_ref(), &body, None)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_rename_or_move(
    state: State<'_, AppState>,
    from_rel: String,
    to_rel: String,
) -> Result<Option<GitCommitSummary>, String> {
    let vault = state.open_vault()?;
    vault
        .rename_or_move(&from_rel, &to_rel, None)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_delete_entry(
    state: State<'_, AppState>,
    rel_path: String,
) -> Result<Option<GitCommitSummary>, String> {
    let vault = state.open_vault()?;
    vault
        .delete_entry(&rel_path, None)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_search(
    state: State<'_, AppState>,
    query: SearchQuery,
) -> Result<Vec<SearchHit>, String> {
    let vault = state.open_vault()?;
    vault.search(&query).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_file_history(
    state: State<'_, AppState>,
    rel_path: String,
    limit: Option<usize>,
) -> Result<Vec<GitCommitSummary>, String> {
    let vault = state.open_vault()?;
    vault
        .file_history(&rel_path, limit.unwrap_or(20))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_commit_diff(state: State<'_, AppState>, commit_oid: String) -> Result<String, String> {
    let vault = state.open_vault()?;
    vault.commit_diff(&commit_oid).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vault_restore_note(
    state: State<'_, AppState>,
    rel_path: String,
    commit_oid: String,
) -> Result<Option<GitCommitSummary>, String> {
    let vault = state.open_vault()?;
    vault
        .restore_note_from_commit(&rel_path, &commit_oid)
        .map_err(|e| e.to_string())
}

// ============================================================================
// Lot 1.6 & Phase 3 : Synchronisation multi-backends & Résolution de conflits
// ============================================================================

#[tauri::command]
pub async fn sync_now(
    state: State<'_, AppState>,
) -> Result<voice2notes_sync_engine::MultiSyncReport, String> {
    let cfg = state.current_config();
    let vault = state.open_vault()?;
    voice2notes_sync_engine::run_configured_sync(vault.root(), &cfg.sync, &cfg.git_author)
        .await
        .map_err(|e| e.to_string())
}

/// Synchronise une seule source (`"git"` ou id d'un backup) : importe ses changements
/// dans le vault local et y pousse les changements locaux.
#[tauri::command]
pub async fn sync_source(
    state: State<'_, AppState>,
    source_id: String,
) -> Result<voice2notes_sync_engine::SyncReport, String> {
    let cfg = state.current_config();
    let vault = state.open_vault()?;
    voice2notes_sync_engine::sync_single_source(
        vault.root(),
        &cfg.sync,
        &cfg.git_author,
        &source_id,
    )
    .await
    .map_err(|e| e.to_string())
}

/// Aligne toutes les sources sur la source de vérité configurée.
#[tauri::command]
pub async fn sync_to_source_of_truth(
    state: State<'_, AppState>,
) -> Result<voice2notes_sync_engine::MultiSyncReport, String> {
    let cfg = state.current_config();
    let vault = state.open_vault()?;
    voice2notes_sync_engine::sync_to_source_of_truth(vault.root(), &cfg.sync, &cfg.git_author)
        .await
        .map_err(|e| e.to_string())
}

/// Télécharge uniquement le contenu d'une source (`"git"` ou id d'un backup) dans le vault local.
#[tauri::command]
pub async fn sync_download_source(
    state: State<'_, AppState>,
    source_id: String,
) -> Result<voice2notes_sync_engine::SyncReport, String> {
    let cfg = state.current_config();
    let vault = state.open_vault()?;
    voice2notes_sync_engine::download_single_source(
        vault.root(),
        &cfg.sync,
        &cfg.git_author,
        &source_id,
    )
    .await
    .map_err(|e| e.to_string())
}

/// Teste la connexion d'une source de stockage optionnelle (Git, FTP, Drive, Obsidian).
#[tauri::command]
pub async fn test_storage_source(
    state: State<'_, AppState>,
    source_id: String,
) -> Result<(), String> {
    let cfg = state.current_config();
    let vault = state.open_vault()?;
    voice2notes_sync_engine::test_single_source(
        vault.root(),
        &cfg.sync,
        &cfg.git_author,
        &source_id,
    )
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_list_conflicts(
    state: State<'_, AppState>,
) -> Result<Vec<voice2notes_sync_engine::ConflictDetail>, String> {
    let vault = state.open_vault()?;
    voice2notes_sync_engine::list_vault_conflicts(&vault).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_resolve_conflict(
    state: State<'_, AppState>,
    conflict_copy_path: String,
    resolution: voice2notes_sync_engine::ConflictResolution,
) -> Result<Option<GitCommitSummary>, String> {
    let vault = state.open_vault()?;
    voice2notes_sync_engine::resolve_vault_conflict(&vault, &conflict_copy_path, resolution)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sync_ai_merge_conflict(
    state: State<'_, AppState>,
    conflict_copy_path: String,
) -> Result<String, String> {
    let vault = state.open_vault()?;
    let conflicts =
        voice2notes_sync_engine::list_vault_conflicts(&vault).map_err(|e| e.to_string())?;
    let detail = conflicts
        .into_iter()
        .find(|c| c.conflict_copy_path == conflict_copy_path)
        .ok_or_else(|| format!("conflit introuvable : {conflict_copy_path}"))?;

    let cfg = state.current_config();
    let router = state.build_router()?;
    let req = voice2notes_llm_client::ChatCompletionRequest::new(
        cfg.agent.model,
        vec![
            voice2notes_llm_client::ChatMessage::system(
                "Fusionne proprement ces deux versions d'une note Markdown sans perdre aucune information utile. Réponds uniquement par le Markdown fusionné final, sans commentaire autour.",
            ),
            voice2notes_llm_client::ChatMessage::user(format!(
                "=== VERSION LOCALE ===\n{}\n\n=== VERSION DISTANTE ===\n{}",
                detail.local_content, detail.remote_content
            )),
        ],
    )
    .with_temperature(0.1);

    let resp = router
        .chat_completions(&req)
        .await
        .map_err(|e| e.to_string())?;
    let merged = resp
        .response
        .choices
        .first()
        .and_then(|c| c.message.content.clone())
        .unwrap_or_default();
    Ok(merged)
}

// ============================================================================
// Phase 2 : Moteur Workflows DAG Embarqué, Assistant Vocal & Recherche Sémantique
// ============================================================================

#[derive(Debug, Serialize)]
pub struct WorkflowCatalogResponse {
    pub saved: Vec<voice2notes_workflow_engine::WorkflowDefinition>,
    pub templates: Vec<voice2notes_workflow_engine::WorkflowDefinition>,
}

#[tauri::command]
pub fn workflow_list(state: State<'_, AppState>) -> Result<WorkflowCatalogResponse, String> {
    let vault = state.open_vault()?;
    let saved = voice2notes_workflow_engine::list_workflows(&vault).map_err(|e| e.to_string())?;
    let templates = voice2notes_workflow_engine::builtin_workflow_templates();
    Ok(WorkflowCatalogResponse { saved, templates })
}

#[tauri::command]
pub fn workflow_save(
    state: State<'_, AppState>,
    workflow: voice2notes_workflow_engine::WorkflowDefinition,
) -> Result<String, String> {
    let vault = state.open_vault()?;
    voice2notes_workflow_engine::save_workflow(&vault, &workflow).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn workflow_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let vault = state.open_vault()?;
    voice2notes_workflow_engine::delete_workflow(&vault, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn workflow_run(
    state: State<'_, AppState>,
    workflow_id: String,
    input: String,
) -> Result<voice2notes_workflow_engine::WorkflowRunReport, String> {
    let vault = state.open_vault()?;
    let workflows =
        voice2notes_workflow_engine::list_workflows(&vault).map_err(|e| e.to_string())?;
    let wf = workflows
        .into_iter()
        .find(|w| w.id == workflow_id)
        .ok_or_else(|| format!("workflow introuvable : {workflow_id}"))?;

    let router = state.build_router()?;
    let executor = voice2notes_workflow_engine::WorkflowExecutor::new(&vault, &router);
    executor
        .run(
            &wf,
            &voice2notes_workflow_engine::TriggerContext {
                input,
                theme: None,
                note_path: None,
            },
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn assistant_ask(
    state: State<'_, AppState>,
    question: String,
) -> Result<voice2notes_workflow_engine::AssistantReply, String> {
    let cfg = state.current_config();
    let vault = state.open_vault()?;
    let router = state.build_router()?;
    let assistant =
        voice2notes_workflow_engine::VoiceAssistant::new(&vault, &router, cfg.agent.model);
    match assistant.ask(&question).await {
        Ok(reply) => Ok(reply),
        Err(err) => {
            // Repli hors-ligne : recherche plein texte locale dans le dépôt Git Markdown
            let hits = vault
                .search(&SearchQuery {
                    text: Some(question.clone()),
                    theme: None,
                    tag: None,
                    limit: 5,
                })
                .unwrap_or_default();
            let referenced_paths: Vec<String> =
                hits.iter().map(|h| h.relative_path.clone()).collect();
            let answer_text = if hits.is_empty() {
                format!(
                    "Mode hors-ligne (FreeLLMAPI non joignable : {err}).\n\
                     Aucune note locale ne correspond à « {question} ». \
                     Configure une source FreeLLMAPI ou externe dans Paramètres pour activer les réponses IA."
                )
            } else {
                let lines: Vec<String> = hits
                    .iter()
                    .map(|h| format!("• {} ({}) : {}", h.title, h.relative_path, h.snippet))
                    .collect();
                format!(
                    "Mode hors-ligne (source IA en échec : {err}) — {} note(s) locale(s) trouvée(s) :\n{}",
                    hits.len(),
                    lines.join("\n")
                )
            };
            Ok(voice2notes_workflow_engine::AssistantReply {
                spoken_summary: format!("{} note(s) trouvée(s) localement.", hits.len()),
                answer_text,
                source_endpoint: None,
                routed_via: Some("recherche-locale".to_string()),
                referenced_paths,
                triggered_workflow_id: None,
            })
        }
    }
}

#[tauri::command]
pub async fn semantic_reindex(
    state: State<'_, AppState>,
) -> Result<voice2notes_workflow_engine::SemanticIndexReport, String> {
    let vault = state.open_vault()?;
    let router = state.build_router()?;
    let mut index = voice2notes_workflow_engine::SemanticIndex::load_or_new(&vault);
    index
        .sync_with_vault(&vault, &router)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn semantic_search(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<voice2notes_workflow_engine::SemanticSearchHit>, String> {
    let vault = state.open_vault()?;
    let router = state.build_router()?;
    let index = voice2notes_workflow_engine::SemanticIndex::load_or_new(&vault);
    index
        .search(&router, &query, limit.unwrap_or(8))
        .await
        .map_err(|e| e.to_string())
}

// ============================================================================
// Consommation LLM & Traitement intelligent des captures audio (Desktop/Android)
// ============================================================================

#[tauri::command]
pub fn get_llm_usage(state: State<'_, AppState>) -> voice2notes_llm_client::LlmUsageSummary {
    state.usage_store.snapshot()
}

#[tauri::command]
pub fn reset_llm_usage(state: State<'_, AppState>) -> voice2notes_llm_client::LlmUsageSummary {
    state.usage_store.reset()
}

#[derive(Debug, Serialize)]
pub struct SavedAudioCapture {
    pub audio_file_path: String,
    pub mime_type: String,
    pub size_bytes: usize,
}

#[tauri::command]
pub fn save_temp_audio_capture(
    state: State<'_, AppState>,
    audio_base64: String,
    mime_type: String,
) -> Result<SavedAudioCapture, String> {
    let bytes = decode_base64(&audio_base64)?;
    if bytes.is_empty() {
        return Err("enregistrement audio vide".to_string());
    }
    let captures_dir = state.captures_dir();
    std::fs::create_dir_all(&captures_dir)
        .map_err(|e| format!("impossible de créer le dossier captures : {e}"))?;
    let ext = extension_for_mime(&mime_type);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let target = captures_dir.join(format!("capture-{ts}.{ext}"));
    std::fs::write(&target, &bytes)
        .map_err(|e| format!("écriture capture audio impossible : {e}"))?;

    Ok(SavedAudioCapture {
        audio_file_path: target.to_string_lossy().to_string(),
        mime_type,
        size_bytes: bytes.len(),
    })
}

fn is_deletable_temp_audio(
    path: &std::path::Path,
    captures_dir: &std::path::Path,
    vault_root: Option<&std::path::Path>,
) -> bool {
    if let Some(root) = vault_root {
        if path.starts_with(root) {
            return false;
        }
    }
    if path.starts_with(captures_dir) {
        return true;
    }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    let is_temp_prefix = lower.starts_with("v2n_")
        || lower.starts_with("voice2notes_")
        || lower.starts_with("capture-");
    let is_audio_ext = [
        ".m4a", ".webm", ".ogg", ".wav", ".mp3", ".aac", ".opus", ".flac",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext));
    is_temp_prefix && is_audio_ext
}

#[tauri::command]
pub fn discard_temp_audio_capture(
    state: State<'_, AppState>,
    audio_file_path: Option<String>,
) -> Result<(), String> {
    let vault_root = state.open_vault().ok().map(|v| v.root().to_path_buf());
    let captures_dir = state.captures_dir();
    if let Some(path) = audio_file_path {
        let p = std::path::Path::new(&path);
        if is_deletable_temp_audio(p, &captures_dir, vault_root.as_deref()) {
            let _ = std::fs::remove_file(p);
        }
    }
    let mut guard = state.active_session.lock().expect("session mutex");
    *guard = None;
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct AiCleanedCapture {
    pub raw_transcript: String,
    pub cleaned_markdown: String,
    pub suggested_title: String,
    pub suggested_theme: Option<String>,
    pub suggested_tags: Vec<String>,
    pub endpoint_used: voice2notes_llm_client::EndpointSource,
    pub model_used: String,
}

#[tauri::command]
pub async fn process_captured_recording_with_ai(
    state: State<'_, AppState>,
    audio_file_path: Option<String>,
    mime_type: Option<String>,
    raw_transcript: Option<String>,
    clean_text: Option<bool>,
    classify_theme: Option<bool>,
) -> Result<AiCleanedCapture, String> {
    let cfg = state.current_config();
    let vault = state.open_vault()?;
    let router = state.build_router()?;
    let do_clean = clean_text.unwrap_or(true);
    let do_classify = classify_theme.unwrap_or(true);

    let mut transcript = raw_transcript.unwrap_or_default().trim().to_string();

    if cfg.voice.use_llm_transcription {
        if let Some(audio_path) = audio_file_path.as_deref().filter(|p| !p.trim().is_empty()) {
            let bytes = std::fs::read(audio_path)
                .map_err(|e| format!("lecture du fichier audio impossible : {e}"))?;
            if !bytes.is_empty() {
                let (filename, resolved_mime) = infer_audio_meta(audio_path, mime_type.as_deref());
                let mut stt_req = voice2notes_llm_client::AudioTranscriptionRequest::new(
                    bytes,
                    filename,
                    resolved_mime,
                );
                stt_req.language = Some(cfg.voice.language.clone());
                match router.transcribe_audio(&stt_req).await {
                    Ok(stt_resp) if !stt_resp.text.trim().is_empty() => {
                        transcript = stt_resp.text.trim().to_string();
                    }
                    Ok(_) => {}
                    Err(err) => {
                        if transcript.is_empty() {
                            return Err(format!(
                                "Transcription Whisper impossible ({err}). Vérifie tes sources IA dans Paramètres › Sources."
                            ));
                        }
                    }
                }
            }
        }
    }

    if transcript.is_empty() {
        return Err(if cfg.voice.use_llm_transcription {
            "Aucun texte ni parole détectée dans l'enregistrement. Tu peux saisir le texte ou stocker l'audio brut."
                .to_string()
        } else {
            "Aucune transcription locale captée pour cet audio. Active « Transcription via LLM (Whisper) » dans Paramètres › Apparence & Voix, ou saisis le texte manuellement."
                .to_string()
        });
    }

    let existing_themes: Vec<String> = vault
        .list_dir(None)
        .unwrap_or_default()
        .into_iter()
        .filter(|e| {
            e.kind == VaultEntryKind::Directory
                && !e.name.starts_with('.')
                && e.name != "_inbox"
                && e.name != "_recordings"
        })
        .map(|e| e.name)
        .collect();

    let themes_str = if existing_themes.is_empty() {
        "Aucun thème existant encore.".to_string()
    } else {
        existing_themes.join(", ")
    };

    let system_prompt = if do_clean {
        format!(
            "Tu es un assistant de prise de notes en français pour voice2Notes.\n\
             Nettoie et affine la transcription/note suivante : supprime tous les mots parasites, hésitations (euh, bah, du coup, en fait…), répétitions et tics de langage, \
             corrige la ponctuation et l'orthographe, structure clairement en Markdown (paragraphes, puces et cases `- [ ]` pour les actions).\n\
             Génère obligatoirement un titre court, précis et informatif (`title`) résumant le sujet de la note.\n\
             Thèmes existants dans le vault : {themes_str}\n\
             {theme_instruction}\n\
             Réponds UNIQUEMENT par un objet JSON valide avec ces champs exacts :\n\
             {{\"title\":\"...\",\"theme\":\"...\",\"tags\":[\"tag1\",\"tag2\"],\"cleaned_markdown\":\"...\"}}",
            theme_instruction = if do_classify {
                "Choisis impérativement le thème existant le plus pertinent (nom exact), ou propose un nouveau nom de thème court (sans slash)."
            } else {
                "Laisse le champ `theme` vide si aucun thème n'est évident."
            }
        )
    } else {
        format!(
            "Tu es un assistant de classement de notes en français pour voice2Notes.\n\
             Ne réécris pas le texte : analyse simplement son sujet et choisis le meilleur thème de destination.\n\
             Thèmes existants dans le vault : {themes_str}\n\
             Choisis impérativement le thème existant le plus pertinent (nom exact), ou propose un nouveau nom de thème court (sans slash).\n\
             Réponds UNIQUEMENT par un objet JSON valide avec ces champs exacts :\n\
             {{\"title\":\"\",\"theme\":\"...\",\"tags\":[\"tag1\",\"tag2\"],\"cleaned_markdown\":\"\"}}"
        )
    };

    let req = voice2notes_llm_client::ChatCompletionRequest::new(
        cfg.agent.model.clone(),
        vec![
            voice2notes_llm_client::ChatMessage::system(system_prompt),
            voice2notes_llm_client::ChatMessage::user(format!(
                "Transcription brute :\n{transcript}"
            )),
        ],
    )
    .with_temperature(0.2);

    let routed = router.chat_completions(&req).await.map_err(|e| {
        format!("Nettoyage IA indisponible ({e}). Vérifie FreeLLMAPI ou stocke la note brute.")
    })?;

    let raw_content = routed
        .response
        .choices
        .first()
        .and_then(|c| c.message.content.clone())
        .unwrap_or_default();

    let parsed = parse_cleaned_json(&raw_content, &transcript);
    let model_used = routed
        .response
        .model
        .clone()
        .or(routed.routed_via.clone())
        .unwrap_or(cfg.agent.model);

    let final_markdown = if do_clean {
        parsed.cleaned_markdown
    } else {
        transcript.clone()
    };
    let final_title = if do_clean {
        parsed.title
    } else {
        String::new()
    };
    let final_theme = if do_classify { parsed.theme } else { None };

    Ok(AiCleanedCapture {
        raw_transcript: transcript,
        cleaned_markdown: final_markdown,
        suggested_title: final_title,
        suggested_theme: final_theme,
        suggested_tags: parsed.tags,
        endpoint_used: routed.source,
        model_used,
    })
}

#[derive(Debug, serde::Deserialize)]
pub struct StoreCaptureRequest {
    pub theme: String,
    pub title: String,
    pub markdown_body: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub audio_file_path: Option<String>,
    #[serde(default = "default_true")]
    pub keep_audio_file: bool,
    #[serde(default)]
    pub source: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize)]
pub struct StoredCaptureReport {
    pub note_path: String,
    pub theme: String,
    pub created_theme: bool,
    pub saved_audio_path: Option<String>,
}

#[tauri::command]
pub fn store_captured_recording(
    state: State<'_, AppState>,
    request: StoreCaptureRequest,
) -> Result<StoredCaptureReport, String> {
    let vault = state.open_vault()?;
    let clean_theme = sanitize_theme_name(&request.theme)?;
    let theme_dir_abs = vault.root().join(&clean_theme);
    let mut created_theme = false;
    if !theme_dir_abs.exists() {
        vault.create_dir(&clean_theme).map_err(|e| e.to_string())?;
        created_theme = true;
    }

    let note_source = match request.source.as_deref() {
        Some("manual") | Some("text") => NoteSource::Manual,
        Some("imported") | Some("document") => NoteSource::Imported,
        _ => NoteSource::Voice,
    };

    let clean_title = if request.title.trim().is_empty() {
        match note_source {
            NoteSource::Manual => "Note texte".to_string(),
            NoteSource::Imported => "Document importé".to_string(),
            NoteSource::Voice => "Note vocale".to_string(),
        }
    } else {
        request.title.trim().to_string()
    };
    let slug = slugify(&clean_title);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let mut saved_audio_path: Option<String> = None;
    let captures_dir = state.captures_dir();
    if let Some(src_audio) = request
        .audio_file_path
        .as_deref()
        .filter(|p| !p.trim().is_empty())
    {
        let src_path = std::path::Path::new(src_audio);
        let is_inside_vault = src_path.starts_with(vault.root());
        let is_temp_capture = is_deletable_temp_audio(src_path, &captures_dir, Some(vault.root()));

        if is_inside_vault {
            if let Ok(rel) = src_path.strip_prefix(vault.root()) {
                saved_audio_path = Some(voice2notes_git_vault::rel_path_to_string(rel));
            }
        } else if request.keep_audio_file && src_path.is_file() {
            let ext = src_path
                .extension()
                .and_then(|e| e.to_str())
                .filter(|e| !e.is_empty())
                .unwrap_or("m4a");
            let rec_dir = vault.root().join("_recordings");
            std::fs::create_dir_all(&rec_dir)
                .map_err(|e| format!("création _recordings impossible : {e}"))?;
            let rel_audio = format!("_recordings/{slug}-{ts}.{ext}");
            let dst_audio = vault.root().join(&rel_audio);
            std::fs::copy(src_path, &dst_audio)
                .map_err(|e| format!("copie fichier audio impossible : {e}"))?;
            saved_audio_path = Some(rel_audio);
        }

        if is_temp_capture {
            let _ = std::fs::remove_file(src_path);
        }
    }

    let candidate_rel = format!("{clean_theme}/{slug}.md");
    let note_rel = if vault.root().join(&candidate_rel).exists() {
        format!("{clean_theme}/{slug}-{ts}.md")
    } else {
        candidate_rel
    };

    let mut body = request.markdown_body.trim().to_string();
    if body.is_empty() {
        body = format!("# {clean_title}\n\n_(Enregistrement audio capturé sans transcription)_");
    }
    if let Some(audio_rel) = &saved_audio_path {
        let link_marker = format!("`{audio_rel}`");
        if !body.contains(&link_marker) {
            body = format!("{body}\n\n---\n\n> Enregistrement audio : {link_marker}");
        }
    }

    let commit_prefix = match note_source {
        NoteSource::Manual => "note",
        NoteSource::Imported => "import",
        NoteSource::Voice => "voice",
    };

    let mut fm = NoteFrontmatter::new(clean_title.clone(), Some(clean_theme.clone()), note_source);
    fm.tags = request.tags;

    vault
        .create_note(
            &note_rel,
            Some(&fm),
            &body,
            Some(&format!(
                "{commit_prefix}: stocke « {clean_title} » dans {clean_theme}"
            )),
        )
        .map_err(|e| e.to_string())?;

    let mut guard = state.active_session.lock().expect("session mutex");
    *guard = None;

    Ok(StoredCaptureReport {
        note_path: note_rel,
        theme: clean_theme,
        created_theme,
        saved_audio_path,
    })
}

#[derive(Debug, Serialize)]
pub struct VaultAudioData {
    pub relative_path: String,
    pub absolute_path: String,
    pub mime_type: String,
    pub size_bytes: usize,
    pub base64: String,
}

#[tauri::command]
pub fn vault_read_audio_file(
    state: State<'_, AppState>,
    rel_path: String,
) -> Result<VaultAudioData, String> {
    let vault = state.open_vault()?;
    let (norm, abs) = vault
        .resolve_existing_file(&rel_path)
        .map_err(|e| e.to_string())?;
    let bytes = std::fs::read(&abs).map_err(|e| format!("lecture audio impossible : {e}"))?;
    let (_, mime_type) = infer_audio_meta(&norm, None);
    let size_bytes = bytes.len();
    let base64 = encode_base64(&bytes);
    Ok(VaultAudioData {
        relative_path: norm,
        absolute_path: abs.to_string_lossy().to_string(),
        mime_type,
        size_bytes,
        base64,
    })
}

#[tauri::command]
pub async fn process_vault_audio_with_ai(
    state: State<'_, AppState>,
    rel_path: String,
) -> Result<AiCleanedCapture, String> {
    let vault = state.open_vault()?;
    let (norm, abs) = vault
        .resolve_existing_file(&rel_path)
        .map_err(|e| e.to_string())?;
    let (_, mime_type) = infer_audio_meta(&norm, None);
    process_captured_recording_with_ai(
        state,
        Some(abs.to_string_lossy().to_string()),
        Some(mime_type),
        None,
        Some(true),
        Some(true),
    )
    .await
}

pub fn open_directory_in_os(path: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(path)
        .map_err(|e| format!("impossible de créer le dossier cible : {e}"))?;

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(path)
            .spawn()
            .map_err(|e| format!("impossible d'ouvrir l'Explorateur Windows : {e}"))?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(path)
            .spawn()
            .map_err(|e| format!("impossible d'ouvrir Finder : {e}"))?;
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(path)
            .spawn()
            .map_err(|e| format!("impossible d'ouvrir le gestionnaire de fichiers : {e}"))?;
        Ok(())
    }
}

#[tauri::command]
pub fn open_vault_in_explorer(state: State<'_, AppState>) -> Result<(), String> {
    let cfg = state.current_config();
    open_directory_in_os(std::path::Path::new(&cfg.vault_path))
}

#[cfg(desktop)]
#[tauri::command]
pub async fn pick_vault_folder(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let current_path = state.current_config().vault_path;
    let mut builder = app
        .dialog()
        .file()
        .set_title("Choisir le dossier du dépôt Git voice2Notes");
    let current = std::path::PathBuf::from(&current_path);
    if current.is_dir() {
        builder = builder.set_directory(current);
    }

    let picked = tauri::async_runtime::spawn_blocking(move || builder.blocking_pick_folder())
        .await
        .map_err(|e| format!("erreur sélecteur de dossier : {e}"))?;

    Ok(picked.and_then(|fp| fp.into_path().ok().map(|p| p.to_string_lossy().to_string())))
}

#[cfg(not(desktop))]
#[tauri::command]
pub async fn pick_vault_folder(
    _app: tauri::AppHandle,
    _state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    Ok(None)
}

struct ParsedAiClean {
    title: String,
    theme: Option<String>,
    tags: Vec<String>,
    cleaned_markdown: String,
}

fn parse_cleaned_json(raw: &str, fallback_transcript: &str) -> ParsedAiClean {
    #[derive(serde::Deserialize)]
    struct RawClean {
        #[serde(default)]
        title: String,
        #[serde(default)]
        theme: Option<String>,
        #[serde(default)]
        tags: Vec<String>,
        #[serde(default)]
        cleaned_markdown: String,
    }

    let trimmed = raw.trim();
    let candidate = if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        &trimmed[start..=end]
    } else {
        trimmed
    };

    if let Ok(parsed) = serde_json::from_str::<RawClean>(candidate) {
        let title = if parsed.title.trim().is_empty() {
            "Note vocale".to_string()
        } else {
            parsed.title.trim().to_string()
        };
        let body = if parsed.cleaned_markdown.trim().is_empty() {
            fallback_transcript.to_string()
        } else {
            parsed.cleaned_markdown.trim().to_string()
        };
        let theme = parsed
            .theme
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        return ParsedAiClean {
            title,
            theme,
            tags: parsed.tags,
            cleaned_markdown: body,
        };
    }

    ParsedAiClean {
        title: "Note vocale".to_string(),
        theme: None,
        tags: Vec::new(),
        cleaned_markdown: if trimmed.is_empty() {
            fallback_transcript.to_string()
        } else {
            trimmed.to_string()
        },
    }
}

fn sanitize_theme_name(raw: &str) -> Result<String, String> {
    let clean: String = raw
        .trim()
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    let trimmed = clean.trim().trim_matches('.');
    if trimmed.is_empty() || trimmed == ".git" {
        return Err("Nom de thème invalide ou vide".to_string());
    }
    Ok(trimmed.to_string())
}

fn slugify(input: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in input.to_lowercase().chars() {
        let mapped = match ch {
            'à' | 'â' | 'ä' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'î' | 'ï' => 'i',
            'ô' | 'ö' => 'o',
            'ù' | 'û' | 'ü' => 'u',
            'ç' => 'c',
            c if c.is_ascii_alphanumeric() => c,
            _ => '-',
        };
        if mapped == '-' {
            if !last_dash && !out.is_empty() {
                out.push('-');
                last_dash = true;
            }
        } else {
            out.push(mapped);
            last_dash = false;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "note-vocale".to_string()
    } else {
        trimmed.chars().take(60).collect()
    }
}

fn extension_for_mime(mime: &str) -> &'static str {
    let lower = mime.to_lowercase();
    if lower.contains("webm") {
        "webm"
    } else if lower.contains("ogg") {
        "ogg"
    } else if lower.contains("wav") {
        "wav"
    } else if lower.contains("mpeg") || lower.contains("mp3") {
        "mp3"
    } else {
        "m4a"
    }
}

fn infer_audio_meta(path: &str, mime_hint: Option<&str>) -> (String, String) {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("m4a")
        .to_lowercase();
    let mime = mime_hint
        .map(|m| m.split(';').next().unwrap_or(m).trim().to_string())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| match ext.as_str() {
            "webm" => "audio/webm".to_string(),
            "ogg" => "audio/ogg".to_string(),
            "wav" => "audio/wav".to_string(),
            "mp3" => "audio/mpeg".to_string(),
            _ => "audio/mp4".to_string(),
        });
    (format!("voice2notes_capture.{ext}"), mime)
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u8;
    for b in input.bytes() {
        if b.is_ascii_whitespace() || b == b'=' {
            continue;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("flux base64 audio invalide".to_string()),
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

// ============================================================================
// Mises à jour in-app (Windows & Android) via GitHub Releases
// ============================================================================

#[tauri::command]
pub async fn check_app_update() -> Result<crate::updater::UpdateInfo, String> {
    crate::updater::check_for_update().await
}

#[tauri::command]
pub async fn install_app_update(
    app: tauri::AppHandle,
    asset_url: String,
    asset_name: String,
    expected_sha256: Option<String>,
) -> Result<crate::updater::InstallUpdateResult, String> {
    crate::updater::download_and_install_update(&app, asset_url, asset_name, expected_sha256).await
}

// ============================================================================
// Gestionnaire de plugins (Catalogue, Installation, Config, Test, Suppression)
// ============================================================================

#[tauri::command]
pub async fn plugins_get_overview(
    state: State<'_, AppState>,
) -> Result<crate::plugins::PluginsOverview, String> {
    crate::plugins::get_plugins_overview(&state).await
}

#[tauri::command]
pub async fn plugins_install(
    state: State<'_, AppState>,
    id_or_url: String,
) -> Result<crate::plugins::InstalledPlugin, String> {
    crate::plugins::install_plugin(&state, id_or_url).await
}

#[tauri::command]
pub fn plugins_uninstall(state: State<'_, AppState>, plugin_id: String) -> Result<(), String> {
    crate::plugins::uninstall_plugin(&state, &plugin_id)
}

#[tauri::command]
pub fn plugins_update_config(
    state: State<'_, AppState>,
    plugin_id: String,
    enabled: bool,
    cli: Option<crate::plugins::CliPluginSpec>,
) -> Result<crate::plugins::InstalledPlugin, String> {
    crate::plugins::update_plugin_config(&state, &plugin_id, enabled, cli)
}

#[tauri::command]
pub async fn plugins_test(
    state: State<'_, AppState>,
    plugin_id: String,
) -> Result<InstanceDiagnostic, String> {
    crate::plugins::test_installed_plugin(&state, &plugin_id).await
}
