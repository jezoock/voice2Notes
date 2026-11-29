use crate::state::{AppConfig, AppState};
use serde::Serialize;
use tauri::State;
use voice2notes_git_vault::{
    GitCommitSummary, NoteDocument, NoteFrontmatter, NoteSource, SearchHit, SearchQuery,
    VaultEntry, VaultEntryKind,
};
use voice2notes_llm_client::{InstanceDiagnostic, RouterAvailability};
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
    pub sync_mode: String,
    pub inbox_count: usize,
    pub pending_proposals_count: usize,
}

#[derive(Debug, Serialize)]
pub struct LlmProbeReport {
    pub primary: InstanceDiagnostic,
    pub backup: Option<InstanceDiagnostic>,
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

    let llm_status = match state.build_router() {
        Ok(router) => router.current_availability().await,
        Err(_) => RouterAvailability::OfflineOrExhausted,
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
pub fn save_config(state: State<'_, AppState>, config: AppConfig) -> Result<AppConfig, String> {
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
    let availability = if primary.competent_ready {
        RouterAvailability::PrimaryLocalReady
    } else if backup.as_ref().is_some_and(|b| b.competent_ready) {
        RouterAvailability::BackupServerActive
    } else {
        RouterAvailability::OfflineOrExhausted
    };
    Ok(LlmProbeReport {
        primary,
        backup,
        availability,
    })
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
    finish_and_organize_with_audio(state, None, false).await
}

#[tauri::command]
pub async fn finish_and_organize_with_audio(
    state: State<'_, AppState>,
    audio_file_path: Option<String>,
    use_high_accuracy_stt: bool,
) -> Result<FinishSessionResponse, String> {
    let mut session = {
        let mut guard = state.active_session.lock().expect("session mutex");
        guard
            .take()
            .ok_or_else(|| "aucune session de dictée active".to_string())?
    };

    let cfg = state.current_config();
    let vault = state.open_vault()?;
    let router = state.build_router()?;

    if let Some(audio_path) = audio_file_path.as_deref() {
        if use_high_accuracy_stt {
            if let Ok(bytes) = std::fs::read(audio_path) {
                if !bytes.is_empty() {
                    let mut stt_req = voice2notes_llm_client::AudioTranscriptionRequest::new(
                        bytes,
                        "voice2notes_capture.m4a",
                        "audio/mp4",
                    );
                    stt_req.language = Some(cfg.voice.language.clone());
                    if let Ok(stt_resp) = router.transcribe_audio(&stt_req).await {
                        session.apply_high_accuracy_transcript(&stt_resp.text);
                    }
                }
            }
        }
        // Libère immédiatement le fichier audio temporaire pour minimiser l'espace occupé.
        let _ = std::fs::remove_file(audio_path);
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
    assistant.ask(&question).await.map_err(|e| e.to_string())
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
