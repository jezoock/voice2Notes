import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { pushDebug, stringifyForDebug } from './debug-log';
import type {
  AiCleanedCapture,
  AppConfig,
  AppStatus,
  ApplyProposalReport,
  AssistantReply,
  ClassificationProposal,
  ConflictDetail,
  ConflictResolution,
  DictationSession,
  DockerActionReport,
  DockerControlAction,
  DockerFreeLlmStatus,
  ExternalLlmSource,
  FinishSessionResponse,
  GitCommitSummary,
  ImportedDocument,
  InstallUpdateResult,
  InstanceDiagnostic,
  LlmProbeReport,
  LlmUsageSummary,
  MultiSyncReport,
  SyncReport,
  NoteDocument,
  NoteFrontmatter,
  CliPluginSpec,
  InstalledPlugin,
  PendingProposalBundle,
  PluginCatalogEntry,
  PluginManifest,
  PluginsOverview,
  ProposalPreview,
  SavedAudioCapture,
  SearchHit,
  SearchQuery,
  SemanticIndexReport,
  SemanticSearchHit,
  StoreCaptureRequest,
  StoredCaptureReport,
  UpdateInfo,
  UtteranceStepResponse,
  VaultAudioData,
  VaultEntry,
  WorkflowCatalogResponse,
  WorkflowDefinition,
  WorkflowRunReport,
} from '../types';

/** `invoke` instrumenté : chaque appel API est tracé dans la fenêtre de debug. */
async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const started = performance.now();
  try {
    const result = await tauriInvoke<T>(command, args);
    pushDebug({
      kind: 'api',
      level: 'info',
      message: `${command} ✓`,
      detail: `args=${stringifyForDebug(args ?? {}, 300)} → ${stringifyForDebug(result, 300)}`,
      durationMs: Math.round(performance.now() - started),
    });
    return result;
  } catch (err) {
    pushDebug({
      kind: 'api',
      level: 'error',
      message: `${command} ✗`,
      detail: `args=${stringifyForDebug(args ?? {}, 300)} → ${stringifyForDebug(err, 500)}`,
      durationMs: Math.round(performance.now() - started),
    });
    throw err;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

// ============================================================================
// Store mémoire de démonstration (actif uniquement en prévisualisation navigateur)
// ============================================================================
const demoConfig: AppConfig = {
  vault_path: './vault',
  git_author: { name: 'voice2Notes', email: 'voice2notes@local' },
  llm: {
    primary_local: {
      base_url: '',
      api_key: '',
      enabled: false,
      timeout_ms: 4000,
    },
    backup_server: null,
    external_sources: [],
    competency: {
      default_model: 'auto:smart',
      preferred_model_patterns: ['gemini', 'llama-3.3-70b', 'qwen'],
      min_ready_models: 1,
    },
    primary_cooldown_secs: 60,
  },
  voice: { wake_word: 'Application', language: 'fr', use_llm_transcription: false },
  agent: { model: 'auto:smart', max_tool_turns: 5, temperature: 0.2 },
  sync: {
    primary_mode: 'git_remote',
    git_remote: null,
    backup_targets: [],
    wifi_only: false,
  },
  desktop: {
    minimize_to_tray: true,
    dictaphone_shortcut: 'Ctrl+Shift+Space',
  },
};

const demoNotes = new Map<string, NoteDocument>([
  [
    'Theme-A/projet-alpha.md',
    {
      relative_path: 'Theme-A/projet-alpha.md',
      frontmatter: {
        id: 'demo-1',
        title: 'Projet Alpha',
        theme: 'Theme-A',
        tags: ['mobile', 'android'],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        source: 'voice',
      },
      body: '# Projet Alpha\n\n## Idées\n\n- Déclenchement rapide en mode dictaphone\n- Stockage Git Markdown',
    },
  ],
]);
const demoDirs = new Set<string>(['_inbox', 'Theme-A']);
let demoSession: DictationSession | null = null;
const demoProposals: PendingProposalBundle[] = [];

function demoPreviewForProposal(proposal: ClassificationProposal): ProposalPreview {
  return {
    proposal_id: proposal.proposal_id,
    summary: proposal.summary,
    target_theme: proposal.target_theme,
    operations: proposal.operations.map((op) => ({
      relative_path: op.relative_path,
      action_label:
        op.op === 'create_dir'
          ? 'Créer le dossier'
          : op.op === 'create_doc'
            ? `Créer le document « ${op.title} »`
            : op.op === 'insert_under_heading'
              ? `Insérer sous la section « ${op.heading} »`
              : op.op === 'append_to_doc'
                ? 'Ajouter à la fin du document'
                : 'Mettre à jour les tags',
      existed_before: demoNotes.has(op.relative_path) || demoDirs.has(op.relative_path),
      diff_lines:
        op.op === 'create_doc'
          ? op.content_markdown.split('\n').map((text) => ({ kind: 'added' as const, text }))
          : op.op === 'append_to_doc' || op.op === 'insert_under_heading'
            ? op.markdown_chunk.split('\n').map((text) => ({ kind: 'added' as const, text }))
            : [{ kind: 'added' as const, text: op.relative_path }],
    })),
  };
}

// ============================================================================
// API IPC typée
// ============================================================================
export async function getAppStatus(): Promise<AppStatus> {
  if (isTauriRuntime()) {
    return invoke<AppStatus>('get_app_status');
  }
  const inboxCount = [...demoNotes.keys()].filter((k) => k.startsWith('_inbox/')).length;
  return {
    version: '0.1.0-preview',
    platform: 'web-preview',
    vault_path: demoConfig.vault_path,
    llm_status: 'offline_or_exhausted',
    llm_enabled_sources: (demoConfig.llm.external_sources ?? []).filter((x) => x.enabled).length,
    llm_ready_sources: 0,
    sync_mode: demoConfig.sync.primary_mode,
    inbox_count: inboxCount,
    pending_proposals_count: demoProposals.length,
  };
}

export async function getConfig(): Promise<AppConfig> {
  if (isTauriRuntime()) {
    return invoke<AppConfig>('get_config');
  }
  return structuredClone(demoConfig);
}

export async function saveConfig(config: AppConfig): Promise<AppConfig> {
  if (isTauriRuntime()) {
    return invoke<AppConfig>('save_config', { config });
  }
  Object.assign(demoConfig, structuredClone(config));
  return structuredClone(demoConfig);
}

export async function probeLlmInstances(): Promise<LlmProbeReport> {
  if (isTauriRuntime()) {
    return invoke<LlmProbeReport>('probe_llm_instances');
  }
  return {
    primary: {
      reachable: true,
      competent_ready: true,
      total_ready_models: 4,
      competent_ready_models: ['gemini-2.5-flash', 'llama-3.3-70b-versatile'],
      error: null,
    },
    backup: demoConfig.llm.backup_server?.enabled
      ? {
          reachable: true,
          competent_ready: true,
          total_ready_models: 2,
          competent_ready_models: ['gemini-2.5-pro'],
          error: null,
        }
      : null,
    externals: (demoConfig.llm.external_sources ?? []).map((ext) => ({
      id: ext.id,
      name: ext.name,
      base_url: ext.base_url,
      diagnostic: {
        reachable: ext.enabled,
        competent_ready: ext.enabled,
        total_ready_models: ext.enabled ? 2 : 0,
        competent_ready_models: ext.enabled ? [ext.model_override || 'auto:smart'] : [],
        error: ext.enabled ? null : 'source désactivée',
      },
    })),
    availability: 'primary_local_ready',
  };
}

export async function probeSingleLlmSource(
  source: ExternalLlmSource,
): Promise<InstanceDiagnostic> {
  if (isTauriRuntime()) {
    return invoke<InstanceDiagnostic>('probe_single_llm_source', { source });
  }
  if (source.kind === 'cli_plugin') {
    const ok = Boolean(source.cli_binary?.trim());
    return {
      reachable: ok,
      competent_ready: ok,
      total_ready_models: ok ? 1 : 0,
      competent_ready_models: ok ? [`cli:${source.cli_binary}`] : [],
      available_models: ok ? [`cli:${source.cli_binary}`] : [],
      error: ok ? null : 'Binaire CLI non renseigné',
    };
  }
  return {
    reachable: Boolean(source.base_url.trim()),
    competent_ready: Boolean(source.base_url.trim()),
    total_ready_models: source.base_url.trim() ? 3 : 0,
    competent_ready_models: source.base_url.trim() ? [source.model_override || 'auto:smart'] : [],
    error: source.base_url.trim() ? null : 'URL vide',
  };
}

export async function startDictationSession(): Promise<DictationSession> {
  if (isTauriRuntime()) {
    return invoke<DictationSession>('start_dictation_session');
  }
  demoSession = {
    config: { ...demoConfig.voice },
    status: 'recording',
    current_theme: null,
    current_target_doc: null,
    requested_new_doc: null,
    current_section_hint: null,
    segments: [],
    directives_log: [],
  };
  return structuredClone(demoSession);
}

export async function feedDictationUtterance(utterance: string): Promise<UtteranceStepResponse> {
  if (isTauriRuntime()) {
    return invoke<UtteranceStepResponse>('feed_dictation_utterance', { utterance });
  }
  if (!demoSession) {
    await startDictationSession();
  }
  const session = demoSession!;
  const trimmed = utterance.trim();
  const wake = session.config.wake_word.toLowerCase();
  if (trimmed.toLowerCase().startsWith(wake)) {
    const rest = trimmed.slice(wake.length).replace(/^[,:;\-\s]+/, '');
    if (/^(termine|stop|fin)/i.test(rest)) {
      session.status = 'finished';
      const cmd = { type: 'stop_and_process' as const };
      session.directives_log.push(cmd);
      return {
        event: { event: 'command_accepted', command: cmd, haptic: 'double_short' },
        session: structuredClone(session),
      };
    }
    if (/^annule/i.test(rest)) {
      session.segments.pop();
      const cmd = { type: 'cancel_last' as const };
      session.directives_log.push(cmd);
      return {
        event: { event: 'command_accepted', command: cmd, haptic: 'double_micro' },
        session: structuredClone(session),
      };
    }
    const themeMatch = rest.match(/^(?:organise|classe|range)\s+dans\s+(.+)$/i);
    if (themeMatch) {
      const theme = themeMatch[1].replace(/[.!?,]+$/, '').trim();
      session.current_theme = theme;
      const cmd = { type: 'set_theme' as const, value: theme };
      session.directives_log.push(cmd);
      return {
        event: { event: 'command_accepted', command: cmd, haptic: 'short_single' },
        session: structuredClone(session),
      };
    }
    const secMatch = rest.match(/^(?:nouvelle\s+section|section)\s+(.+)$/i);
    if (secMatch) {
      const sec = secMatch[1].replace(/[.!?,]+$/, '').trim();
      session.current_section_hint = sec;
      const cmd = { type: 'new_section' as const, value: sec };
      session.directives_log.push(cmd);
      return {
        event: { event: 'command_accepted', command: cmd, haptic: 'short_single' },
        session: structuredClone(session),
      };
    }
  }
  session.segments.push({
    text: trimmed,
    theme: session.current_theme,
    target_doc: session.current_target_doc,
    section_hint: session.current_section_hint,
  });
  return {
    event: { event: 'dictation_appended', text: trimmed },
    session: structuredClone(session),
  };
}

export async function finishAndOrganizeSession(): Promise<FinishSessionResponse> {
  return finishAndOrganizeWithAudio(null, false);
}

export async function finishAndOrganizeWithAudio(
  audioFilePath: string | null,
  useHighAccuracyStt: boolean,
  overrideText: string | null = null,
): Promise<FinishSessionResponse> {
  if (isTauriRuntime()) {
    return invoke<FinishSessionResponse>('finish_and_organize_with_audio', {
      audioFilePath,
      useHighAccuracyStt,
      overrideText,
    });
  }
  const session = demoSession;
  demoSession = null;
  const theme = session?.current_theme ?? 'Theme-A';
  const markdown = (
    overrideText?.trim() ||
    session?.segments.map((s) => `- ${s.text}`).join('\n') ||
    '- Note vide'
  ).trim();
  const proposal: ClassificationProposal = {
    proposal_id: crypto.randomUUID(),
    summary: `Note vocale classée dans ${theme}`,
    target_theme: theme,
    cleaned_markdown: markdown,
    operations: [
      {
        op: 'append_to_doc',
        relative_path: `${theme.replace(/\s+/g, '-')}/notes.md`,
        markdown_chunk: markdown,
      },
    ],
    source_endpoint: 'primary_local',
    routed_via: 'demo/gemini-2.5-flash',
    inbox_source_path: null,
  };
  const preview = demoPreviewForProposal(proposal);
  demoProposals.push({ proposal, preview });
  return { outcome: { outcome: 'proposal_ready', proposal }, preview };
}

export async function processInboxDrafts(): Promise<PendingProposalBundle[]> {
  if (isTauriRuntime()) {
    return invoke<PendingProposalBundle[]>('process_inbox_drafts');
  }
  return structuredClone(demoProposals);
}

export async function listPendingProposals(): Promise<PendingProposalBundle[]> {
  if (isTauriRuntime()) {
    return invoke<PendingProposalBundle[]>('list_pending_proposals');
  }
  return structuredClone(demoProposals);
}

export async function previewEditedProposal(
  proposal: ClassificationProposal,
): Promise<ProposalPreview> {
  if (isTauriRuntime()) {
    return invoke<ProposalPreview>('preview_edited_proposal', { proposal });
  }
  return demoPreviewForProposal(proposal);
}

export async function approveProposal(
  proposal: ClassificationProposal,
): Promise<ApplyProposalReport> {
  if (isTauriRuntime()) {
    return invoke<ApplyProposalReport>('approve_proposal', { proposal });
  }
  for (const op of proposal.operations) {
    if (op.op === 'create_dir') {
      demoDirs.add(op.relative_path);
    } else if (op.op === 'create_doc') {
      demoNotes.set(op.relative_path, {
        relative_path: op.relative_path,
        frontmatter: {
          id: crypto.randomUUID(),
          title: op.title,
          theme: proposal.target_theme,
          tags: op.tags,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          source: 'voice',
        },
        body: op.content_markdown,
      });
    } else if (op.op === 'append_to_doc' || op.op === 'insert_under_heading') {
      const existing = demoNotes.get(op.relative_path);
      const prevBody = existing?.body ?? '';
      demoNotes.set(op.relative_path, {
        relative_path: op.relative_path,
        frontmatter: existing?.frontmatter ?? {
          id: crypto.randomUUID(),
          title: op.relative_path.split('/').pop()?.replace(/\.md$/, '') ?? 'Note',
          theme: proposal.target_theme,
          tags: [],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          source: 'voice',
        },
        body: prevBody ? `${prevBody}\n\n${op.markdown_chunk}` : op.markdown_chunk,
      });
      const dir = op.relative_path.split('/').slice(0, -1).join('/');
      if (dir) demoDirs.add(dir);
    }
  }
  const idx = demoProposals.findIndex((b) => b.proposal.proposal_id === proposal.proposal_id);
  if (idx >= 0) demoProposals.splice(idx, 1);
  return {
    proposal_id: proposal.proposal_id,
    applied_paths: proposal.operations.map((o) => o.relative_path),
    commits: [
      {
        oid: 'demo0001',
        short_oid: 'demo000',
        message: `note: ${proposal.summary}`,
        author: 'voice2Notes',
        timestamp: new Date().toISOString(),
      },
    ],
    deleted_inbox_path: proposal.inbox_source_path,
  };
}

export async function rejectProposal(
  proposalId: string,
  keepInInbox: boolean,
): Promise<string | null> {
  if (isTauriRuntime()) {
    return invoke<string | null>('reject_proposal', { proposalId, keepInInbox });
  }
  const idx = demoProposals.findIndex((b) => b.proposal.proposal_id === proposalId);
  if (idx >= 0) {
    const [removed] = demoProposals.splice(idx, 1);
    if (keepInInbox) {
      const path = `_inbox/demo_${Date.now()}.md`;
      demoNotes.set(path, {
        relative_path: path,
        frontmatter: null,
        body: removed.proposal.cleaned_markdown,
      });
      return path;
    }
  }
  return null;
}

export async function vaultListDir(relDir: string | null): Promise<VaultEntry[]> {
  if (isTauriRuntime()) {
    return invoke<VaultEntry[]>('vault_list_dir', { relDir });
  }
  const prefix = relDir ? `${relDir}/` : '';
  const entries = new Map<string, VaultEntry>();
  for (const dir of demoDirs) {
    if (!relDir && !dir.includes('/')) {
      entries.set(dir, { relative_path: dir, name: dir, kind: 'directory' });
    } else if (relDir && dir.startsWith(prefix)) {
      const sub = dir.slice(prefix.length).split('/')[0];
      const full = `${prefix}${sub}`;
      entries.set(full, { relative_path: full, name: sub, kind: 'directory' });
    }
  }
  for (const path of demoNotes.keys()) {
    if (!relDir && !path.includes('/')) {
      entries.set(path, { relative_path: path, name: path, kind: 'markdown_file' });
    } else if (relDir && path.startsWith(prefix)) {
      const rest = path.slice(prefix.length);
      if (!rest.includes('/')) {
        entries.set(path, { relative_path: path, name: rest, kind: 'markdown_file' });
      }
    }
  }
  return [...entries.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

export async function vaultCreateDir(relDir: string): Promise<GitCommitSummary | null> {
  if (isTauriRuntime()) {
    return invoke<GitCommitSummary | null>('vault_create_dir', { relDir });
  }
  demoDirs.add(relDir);
  return null;
}

export async function vaultReadNote(relPath: string): Promise<NoteDocument> {
  if (isTauriRuntime()) {
    return invoke<NoteDocument>('vault_read_note', { relPath });
  }
  const doc = demoNotes.get(relPath);
  if (!doc) throw new Error(`Note introuvable : ${relPath}`);
  return structuredClone(doc);
}

export async function vaultCreateNote(
  relPath: string,
  title: string,
  theme: string | null,
  tags: string[],
  body: string,
): Promise<GitCommitSummary | null> {
  if (isTauriRuntime()) {
    return invoke<GitCommitSummary | null>('vault_create_note', {
      relPath,
      title,
      theme,
      tags,
      body,
    });
  }
  demoNotes.set(relPath, {
    relative_path: relPath,
    frontmatter: {
      id: crypto.randomUUID(),
      title,
      theme,
      tags,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      source: 'manual',
    },
    body,
  });
  return null;
}

export async function vaultUpdateNote(
  relPath: string,
  frontmatter: NoteFrontmatter | null,
  body: string,
): Promise<GitCommitSummary | null> {
  if (isTauriRuntime()) {
    return invoke<GitCommitSummary | null>('vault_update_note', {
      relPath,
      frontmatter,
      body,
    });
  }
  demoNotes.set(relPath, { relative_path: relPath, frontmatter, body });
  return null;
}

export async function vaultRenameOrMove(
  fromRel: string,
  toRel: string,
): Promise<GitCommitSummary | null> {
  if (isTauriRuntime()) {
    return invoke<GitCommitSummary | null>('vault_rename_or_move', { fromRel, toRel });
  }
  const doc = demoNotes.get(fromRel);
  if (doc) {
    demoNotes.delete(fromRel);
    demoNotes.set(toRel, { ...doc, relative_path: toRel });
  }
  return null;
}

export async function vaultDeleteEntry(relPath: string): Promise<GitCommitSummary | null> {
  if (isTauriRuntime()) {
    return invoke<GitCommitSummary | null>('vault_delete_entry', { relPath });
  }
  demoNotes.delete(relPath);
  demoDirs.delete(relPath);
  return null;
}

export async function vaultSearch(query: SearchQuery): Promise<SearchHit[]> {
  if (isTauriRuntime()) {
    return invoke<SearchHit[]>('vault_search', { query });
  }
  const needle = (query.text ?? '').toLowerCase();
  return [...demoNotes.values()]
    .filter(
      (d) =>
        !needle ||
        d.body.toLowerCase().includes(needle) ||
        d.relative_path.toLowerCase().includes(needle) ||
        (d.frontmatter?.title.toLowerCase().includes(needle) ?? false),
    )
    .map((d) => ({
      relative_path: d.relative_path,
      title: d.frontmatter?.title ?? d.relative_path,
      theme: d.frontmatter?.theme ?? null,
      tags: d.frontmatter?.tags ?? [],
      snippet: d.body.split('\n').find((l) => l.trim().length > 0) ?? '',
      score: 10,
    }));
}

export async function vaultFileHistory(
  relPath: string,
  limit = 20,
): Promise<GitCommitSummary[]> {
  if (isTauriRuntime()) {
    return invoke<GitCommitSummary[]>('vault_file_history', { relPath, limit });
  }
  return [
    {
      oid: 'demo12345678',
      short_oid: 'demo123',
      message: `note: version initiale ${relPath}`,
      author: 'voice2Notes',
      timestamp: new Date().toISOString(),
    },
  ];
}

export async function vaultCommitDiff(commitOid: string): Promise<string> {
  if (isTauriRuntime()) {
    return invoke<string>('vault_commit_diff', { commitOid });
  }
  return `+ # Aperçu diff du commit ${commitOid}`;
}

export async function vaultRestoreNote(
  relPath: string,
  commitOid: string,
): Promise<GitCommitSummary | null> {
  if (isTauriRuntime()) {
    return invoke<GitCommitSummary | null>('vault_restore_note', { relPath, commitOid });
  }
  return null;
}

const demoWorkflows: WorkflowDefinition[] = [];
const demoTemplates: WorkflowDefinition[] = [
  {
    id: 'briefing-tasks',
    name: 'Synthèse vocale des tâches en cours',
    enabled: true,
    trigger: { type: 'voice_command', phrase_pattern: 'résume mes tâches' },
    steps: [
      { id: 'tasks', depends_on: [], action: { kind: 'list_pending_tasks', theme_filter: null } },
      {
        id: 'summary',
        depends_on: ['tasks'],
        action: {
          kind: 'llm_prompt',
          model: 'auto:fast',
          prompt_template: 'Résume ces tâches : {{tasks.output}}',
        },
      },
      { id: 'speak', depends_on: ['summary'], action: { kind: 'speak_tts', text_template: '{{summary.output}}' } },
    ],
  },
];

export async function syncNow(): Promise<MultiSyncReport> {
  if (isTauriRuntime()) {
    return invoke<MultiSyncReport>('sync_now');
  }
  return {
    primary: {
      backend: 'git_remote',
      pulled_files: 0,
      pushed_files: 0,
      conflicts: [],
      synced_at: new Date().toISOString(),
    },
    backups: [],
    warnings: [],
  };
}

export async function syncSource(sourceId: string): Promise<SyncReport> {
  if (isTauriRuntime()) {
    return invoke<SyncReport>('sync_source', { sourceId });
  }
  return {
    backend: sourceId === 'git' ? 'git_remote' : 'ftp_backup',
    pulled_files: 0,
    pushed_files: 0,
    conflicts: [],
    synced_at: new Date().toISOString(),
  };
}

export async function downloadSource(sourceId: string): Promise<SyncReport> {
  if (isTauriRuntime()) {
    return invoke<SyncReport>('sync_download_source', { sourceId });
  }
  return {
    backend: sourceId === 'git' ? 'git_remote' : 'ftp_backup',
    pulled_files: 0,
    pushed_files: 0,
    conflicts: [],
    synced_at: new Date().toISOString(),
  };
}

export async function syncToSourceOfTruth(): Promise<MultiSyncReport> {
  if (isTauriRuntime()) {
    return invoke<MultiSyncReport>('sync_to_source_of_truth');
  }
  return { primary: null, backups: [], warnings: [] };
}

export async function testStorageSource(sourceId: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke<void>('test_storage_source', { sourceId });
  }
}

export async function syncListConflicts(): Promise<ConflictDetail[]> {
  if (isTauriRuntime()) {
    return invoke<ConflictDetail[]>('sync_list_conflicts');
  }
  return [];
}

export async function syncResolveConflict(
  conflictCopyPath: string,
  resolution: ConflictResolution,
): Promise<GitCommitSummary | null> {
  if (isTauriRuntime()) {
    return invoke<GitCommitSummary | null>('sync_resolve_conflict', {
      conflictCopyPath,
      resolution,
    });
  }
  return null;
}

export async function syncAiMergeConflict(conflictCopyPath: string): Promise<string> {
  if (isTauriRuntime()) {
    return invoke<string>('sync_ai_merge_conflict', { conflictCopyPath });
  }
  return `# Fusion proposée pour ${conflictCopyPath}`;
}

export async function workflowList(): Promise<WorkflowCatalogResponse> {
  if (isTauriRuntime()) {
    return invoke<WorkflowCatalogResponse>('workflow_list');
  }
  return { saved: structuredClone(demoWorkflows), templates: structuredClone(demoTemplates) };
}

export async function workflowSave(workflow: WorkflowDefinition): Promise<string> {
  if (isTauriRuntime()) {
    return invoke<string>('workflow_save', { workflow });
  }
  const idx = demoWorkflows.findIndex((w) => w.id === workflow.id);
  if (idx >= 0) demoWorkflows[idx] = structuredClone(workflow);
  else demoWorkflows.push(structuredClone(workflow));
  return `.voice2notes/workflows/${workflow.id}.json`;
}

export async function workflowDelete(id: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke<void>('workflow_delete', { id });
    return;
  }
  const idx = demoWorkflows.findIndex((w) => w.id === id);
  if (idx >= 0) demoWorkflows.splice(idx, 1);
}

export async function workflowRun(
  workflowId: string,
  input: string,
): Promise<WorkflowRunReport> {
  if (isTauriRuntime()) {
    return invoke<WorkflowRunReport>('workflow_run', { workflowId, input });
  }
  const wf = demoWorkflows.find((w) => w.id === workflowId);
  return {
    workflow_id: workflowId,
    workflow_name: wf?.name ?? workflowId,
    succeeded: true,
    steps: [{ step_id: 'demo', output: 'Exécution démo OK' }],
    spoken_responses: ['Workflow exécuté avec succès en mode aperçu.'],
    notifications: [],
    error: null,
  };
}

export async function assistantAsk(question: string): Promise<AssistantReply> {
  if (isTauriRuntime()) {
    return invoke<AssistantReply>('assistant_ask', { question });
  }
  return {
    answer_text: `Aperçu assistant pour « ${question} » : consultez Theme-A/projet-alpha.md.`,
    spoken_summary: `Voici le résultat pour ${question}.`,
    source_endpoint: 'primary_local',
    routed_via: 'demo/gemini-2.5-flash',
    referenced_paths: ['Theme-A/projet-alpha.md'],
    triggered_workflow_id: null,
  };
}

export async function semanticReindex(): Promise<SemanticIndexReport> {
  if (isTauriRuntime()) {
    return invoke<SemanticIndexReport>('semantic_reindex');
  }
  return { total_indexed: demoNotes.size, updated_count: demoNotes.size };
}

export async function semanticSearch(
  query: string,
  limit = 8,
): Promise<SemanticSearchHit[]> {
  if (isTauriRuntime()) {
    return invoke<SemanticSearchHit[]>('semantic_search', { query, limit });
  }
  return [...demoNotes.values()].slice(0, limit).map((d) => ({
    relative_path: d.relative_path,
    title: d.frontmatter?.title ?? d.relative_path,
    snippet: d.body.split('\n')[0] ?? '',
    similarity: 0.92,
  }));
}

export async function getLlmUsage(): Promise<LlmUsageSummary> {
  if (isTauriRuntime()) {
    return invoke<LlmUsageSummary>('get_llm_usage');
  }
  return {
    total_requests: 0,
    total_prompt_tokens: 0,
    total_completion_tokens: 0,
    total_tokens: 0,
    total_failovers: 0,
    total_rate_limits: 0,
    by_model: [],
    updated_at: null,
  };
}

export async function resetLlmUsage(): Promise<LlmUsageSummary> {
  if (isTauriRuntime()) {
    return invoke<LlmUsageSummary>('reset_llm_usage');
  }
  return getLlmUsage();
}

export async function saveTempAudioCapture(
  audioBase64: string,
  mimeType: string,
): Promise<SavedAudioCapture> {
  if (isTauriRuntime()) {
    return invoke<SavedAudioCapture>('save_temp_audio_capture', {
      audioBase64,
      mimeType,
    });
  }
  return {
    audio_file_path: 'demo-capture.webm',
    mime_type: mimeType,
    size_bytes: Math.floor((audioBase64.length * 3) / 4),
  };
}

export async function discardTempAudioCapture(audioFilePath: string | null): Promise<void> {
  if (isTauriRuntime()) {
    await invoke('discard_temp_audio_capture', { audioFilePath });
  }
}

export async function processCapturedRecordingWithAi(
  audioFilePath: string | null,
  mimeType: string | null,
  rawTranscript: string | null,
  cleanText = true,
  classifyTheme = true,
): Promise<AiCleanedCapture> {
  if (isTauriRuntime()) {
    return invoke<AiCleanedCapture>('process_captured_recording_with_ai', {
      audioFilePath,
      mimeType,
      rawTranscript,
      cleanText,
      classifyTheme,
    });
  }
  const text = rawTranscript?.trim() || 'Transcription de démonstration générée depuis l’audio.';
  return {
    raw_transcript: text,
    cleaned_markdown: cleanText ? `# Note nettoyée\n\n- ${text}` : text,
    suggested_title: cleanText ? 'Note nettoyée IA' : '',
    suggested_theme: classifyTheme ? 'Theme-A' : null,
    suggested_tags: ['voix'],
    endpoint_used: 'primary_local',
    model_used: 'demo/gemini-2.5-flash',
  };
}

export async function storeCapturedRecording(
  request: StoreCaptureRequest,
): Promise<StoredCaptureReport> {
  if (isTauriRuntime()) {
    return invoke<StoredCaptureReport>('store_captured_recording', { request });
  }
  const theme = request.theme.trim() || 'Notes';
  const createdTheme = !demoDirs.has(theme);
  demoDirs.add(theme);
  const slug =
    request.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'note-vocale';
  const relPath = `${theme}/${slug}.md`;
  const now = new Date().toISOString();
  demoNotes.set(relPath, {
    relative_path: relPath,
    frontmatter: {
      id: `demo-${Date.now()}`,
      title: request.title,
      theme,
      tags: request.tags,
      created_at: now,
      updated_at: now,
      source: 'voice',
    },
    body: request.markdown_body,
  });
  return {
    note_path: relPath,
    theme,
    created_theme: createdTheme,
    saved_audio_path: request.keep_audio_file && request.audio_file_path ? '_recordings/demo.webm' : null,
  };
}

export async function vaultReadAudioFile(relPath: string): Promise<VaultAudioData> {
  if (isTauriRuntime()) {
    return invoke<VaultAudioData>('vault_read_audio_file', { relPath });
  }
  return {
    relative_path: relPath,
    absolute_path: relPath,
    mime_type: 'audio/webm',
    size_bytes: 0,
    base64: '',
  };
}

export async function processVaultAudioWithAi(relPath: string): Promise<AiCleanedCapture> {
  if (isTauriRuntime()) {
    return invoke<AiCleanedCapture>('process_vault_audio_with_ai', { relPath });
  }
  return processCapturedRecordingWithAi(relPath, 'audio/webm', null);
}

export async function openVaultInExplorer(): Promise<void> {
  if (isTauriRuntime()) {
    await invoke<void>('open_vault_in_explorer');
  }
}

export async function pickVaultFolder(): Promise<string | null> {
  if (isTauriRuntime()) {
    return invoke<string | null>('pick_vault_folder');
  }
  return null;
}

export async function dockerFreeLlmStatus(): Promise<DockerFreeLlmStatus> {
  if (isTauriRuntime()) {
    return invoke<DockerFreeLlmStatus>('docker_freellmapi_status');
  }
  return {
    supported: true,
    docker_installed: true,
    docker_version: 'Docker version 27.0.0 (aperçu)',
    docker_running: true,
    compose_available: true,
    compose_dir: './freellmapi',
    compose_exists: false,
    container_exists: false,
    container_running: false,
    container_status: 'Non installé',
    image: 'ghcr.io/tashfeenahmed/freellmapi:latest',
    port: 3001,
    host_bind: '127.0.0.1',
    api_base_url: 'http://127.0.0.1:3001/v1',
    dashboard_url: 'http://127.0.0.1:3001',
    api_healthy: false,
    error: null,
  };
}

export async function dockerFreeLlmInstall(
  port = 3001,
  exposeLan = false,
  autoConfigureApp = true,
): Promise<DockerActionReport> {
  if (isTauriRuntime()) {
    return invoke<DockerActionReport>('docker_freellmapi_install', {
      port,
      exposeLan,
      autoConfigureApp,
    });
  }
  const status = await dockerFreeLlmStatus();
  return {
    status: {
      ...status,
      compose_exists: true,
      container_exists: true,
      container_running: true,
      container_status: 'Up 5 seconds (healthy)',
      port,
      host_bind: exposeLan ? '0.0.0.0' : '127.0.0.1',
      api_base_url: `http://127.0.0.1:${port}/v1`,
      dashboard_url: `http://127.0.0.1:${port}`,
      api_healthy: true,
    },
    output: 'Container voice2notes-freellmapi Started (mode aperçu)',
    updated_config: null,
  };
}

export async function dockerFreeLlmControl(
  action: DockerControlAction,
  removeVolume = false,
): Promise<DockerActionReport> {
  if (isTauriRuntime()) {
    return invoke<DockerActionReport>('docker_freellmapi_control', {
      action,
      removeVolume,
    });
  }
  const status = await dockerFreeLlmStatus();
  return { status, output: `Action ${action} simulée`, updated_config: null };
}

export async function dockerFreeLlmLogs(tail = 80): Promise<string> {
  if (isTauriRuntime()) {
    return invoke<string>('docker_freellmapi_logs', { tail });
  }
  return '[aperçu] FreeLLMAPI prêt sur http://127.0.0.1:3001';
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke<void>('open_external_url', { url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function fetchDocumentFromUrl(url: string): Promise<ImportedDocument> {
  if (isTauriRuntime()) {
    return invoke<ImportedDocument>('fetch_document_from_url', { url });
  }
  const cleanUrl = url.trim();
  const raw = `Navigation: Accueil | Blog | Contact\n\n# Contenu de ${cleanUrl}\n\nCeci est un aperçu en mode navigateur.\n\n© 2026 Mentions légales`;
  const cleaned = `# Contenu de ${cleanUrl}\n\nCeci est un aperçu en mode navigateur.`;
  return {
    title: cleanUrl.replace(/^https?:\/\//, '').slice(0, 60) || 'Page importée',
    source_label: cleanUrl,
    detected_kind: 'html',
    raw_content: raw,
    cleaned_content: cleaned,
    removed_chrome_blocks: 2,
    summary: 'Habillage web retiré (2 bloc(s) : aperçu navigateur)',
  };
}

export async function parseUploadedDocument(
  filename: string,
  content: string,
): Promise<ImportedDocument> {
  if (isTauriRuntime()) {
    return invoke<ImportedDocument>('parse_uploaded_document', { filename, content });
  }
  const title = filename.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || 'Document importé';
  const stripped = content
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<(header|nav|footer|aside)[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+\n/g, '\n')
    .trim();
  return {
    title,
    source_label: filename,
    detected_kind: filename.toLowerCase().endsWith('.html') ? 'html' : 'text',
    raw_content: content.trim(),
    cleaned_content: stripped || content.trim(),
    removed_chrome_blocks: stripped.length < content.trim().length ? 1 : 0,
    summary: `Document importé (${(stripped || content.trim()).length} car.)`,
  };
}

export async function checkAppUpdate(): Promise<UpdateInfo> {
  if (isTauriRuntime()) {
    return invoke<UpdateInfo>('check_app_update');
  }
  return {
    current_version: '0.1.0-demo',
    latest_version: '0.1.0-demo',
    update_available: false,
    release_url: 'https://github.com/jezoock/voice2Notes/releases',
    release_notes: '',
    asset_name: null,
    asset_url: null,
    asset_size: null,
    sha256: null,
  };
}

export async function installAppUpdate(
  assetUrl: string,
  assetName: string,
  expectedSha256: string | null,
): Promise<InstallUpdateResult> {
  if (isTauriRuntime()) {
    return invoke<InstallUpdateResult>('install_app_update', {
      assetUrl,
      assetName,
      expectedSha256,
    });
  }
  return {
    action: 'downloaded',
    file_path: null,
    message: 'Mode démo navigateur : aucune installation effectuée.',
  };
}

// ============================================================================
// Gestionnaire de plugins (Catalogue, Installation, Config, Test, Suppression)
// ============================================================================

const DEMO_PLUGIN_MANIFESTS: PluginManifest[] = [
  {
    id: 'cli-antigravity',
    name: 'Antigravity CLI',
    version: '1.1.0',
    author: 'voice2Notes',
    description: 'Exécute les requêtes IA via Antigravity CLI (agy) sans passer par une API HTTP.',
    category: 'llm_cli',
    install_hint: 'Installe Antigravity CLI (agy) et connecte-toi une première fois en lançant agy.',
    cli: {
      binary: 'agy',
      args: ['--output-format', 'text', '-p', '{{prompt}}'],
      model_flag: '--model',
      version_args: ['--version'],
      pass_prompt_via_stdin: false,
      default_model: '',
      timeout_ms: 90000,
    },
  },
  {
    id: 'cli-gemini',
    name: 'Gemini CLI',
    version: '1.0.0',
    author: 'voice2Notes',
    description: 'Utilise le CLI officiel Google Gemini (gemini) localement sans clé API HTTP.',
    category: 'llm_cli',
    install_hint: 'npm install -g @google/gemini-cli && gemini',
    cli: {
      binary: 'gemini',
      args: ['-p', ''],
      model_flag: '-m',
      version_args: ['--version'],
      pass_prompt_via_stdin: true,
      default_model: '',
      timeout_ms: 90000,
    },
  },
  {
    id: 'cli-claude',
    name: 'Claude CLI',
    version: '1.0.0',
    author: 'voice2Notes',
    description: 'Appelle Claude en ligne de commande (claude -p) sans passer par une API HTTP.',
    category: 'llm_cli',
    install_hint: 'npm install -g @anthropic-ai/claude-code && claude login',
    cli: {
      binary: 'claude',
      args: ['-p'],
      model_flag: '--model',
      version_args: ['--version'],
      pass_prompt_via_stdin: true,
      default_model: '',
      timeout_ms: 90000,
    },
  },
  {
    id: 'cli-claude-code',
    name: 'Claude Code CLI',
    version: '1.0.0',
    author: 'voice2Notes',
    description: 'Utilise Claude Code en mode headless texte (--output-format text --no-session-persistence).',
    category: 'llm_cli',
    install_hint: 'npm install -g @anthropic-ai/claude-code && claude login',
    cli: {
      binary: 'claude',
      args: ['-p', '--output-format', 'text', '--no-session-persistence'],
      model_flag: '--model',
      version_args: ['--version'],
      pass_prompt_via_stdin: true,
      default_model: '',
      timeout_ms: 90000,
    },
  },
  {
    id: 'cli-opencode',
    name: 'OpenCode CLI',
    version: '1.0.0',
    author: 'voice2Notes',
    description: 'Exécute les prompts IA via OpenCode CLI (opencode run) sans passer par une API HTTP.',
    category: 'llm_cli',
    install_hint: 'npm install -g opencode-ai',
    cli: {
      binary: 'opencode',
      args: ['run'],
      model_flag: '--model',
      version_args: ['--version'],
      pass_prompt_via_stdin: true,
      default_model: '',
      timeout_ms: 90000,
    },
  },
];

const demoInstalledPlugins = new Map<string, InstalledPlugin>();

function syncDemoCliSource(manifest: PluginManifest, enabled: boolean): void {
  if (!manifest.cli) return;
  const sourceId = `plugin-${manifest.id}`;
  const list = [...(demoConfig.llm.external_sources ?? [])];
  const idx = list.findIndex((s) => s.plugin_id === manifest.id || s.id === sourceId);
  const entry: ExternalLlmSource = {
    id: sourceId,
    name: manifest.name,
    kind: 'cli_plugin',
    base_url: '',
    api_key: '',
    model_override: manifest.cli.default_model.trim() || null,
    preferred_models: idx >= 0 ? list[idx].preferred_models ?? [] : [],
    plugin_id: manifest.id,
    cli_binary: manifest.cli.binary,
    cli_args: [...manifest.cli.args],
    cli_model_flag: manifest.cli.model_flag,
    cli_version_args: [...manifest.cli.version_args],
    cli_stdin: manifest.cli.pass_prompt_via_stdin,
    enabled,
    timeout_ms: manifest.cli.timeout_ms,
  };
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);
  demoConfig.llm.external_sources = list;
}

export async function pluginsGetOverview(): Promise<PluginsOverview> {
  if (isTauriRuntime()) {
    return invoke<PluginsOverview>('plugins_get_overview');
  }
  const catalog: PluginCatalogEntry[] = DEMO_PLUGIN_MANIFESTS.map((m) => {
    const inst = demoInstalledPlugins.get(m.id);
    return {
      id: m.id,
      name: m.name,
      version: m.version,
      author: m.author,
      description: m.description,
      category: m.category,
      manifest_url: `https://raw.githubusercontent.com/jezoock/voice2Notes/main/plugins/${m.id}/plugin.json`,
      installed: Boolean(inst),
      installed_version: inst?.manifest.version ?? null,
      install_hint: m.install_hint,
      default_binary: m.cli?.binary ?? null,
    };
  });
  return {
    installed: [...demoInstalledPlugins.values()].map((p) => structuredClone(p)),
    catalog,
    registry_online: false,
  };
}

export async function pluginsInstall(idOrUrl: string): Promise<InstalledPlugin> {
  if (isTauriRuntime()) {
    return invoke<InstalledPlugin>('plugins_install', { idOrUrl });
  }
  const manifest = DEMO_PLUGIN_MANIFESTS.find((m) => m.id === idOrUrl.trim());
  if (!manifest) {
    throw new Error(`Plugin « ${idOrUrl} » introuvable en mode aperçu.`);
  }
  const installed: InstalledPlugin = {
    manifest: structuredClone(manifest),
    enabled: true,
    installed_at: String(Math.floor(Date.now() / 1000)),
    source_url: null,
    linked_source_id: manifest.cli ? `plugin-${manifest.id}` : null,
  };
  demoInstalledPlugins.set(manifest.id, installed);
  syncDemoCliSource(installed.manifest, true);
  return structuredClone(installed);
}

export async function pluginsUninstall(pluginId: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke<void>('plugins_uninstall', { pluginId });
    return;
  }
  demoInstalledPlugins.delete(pluginId);
  demoConfig.llm.external_sources = (demoConfig.llm.external_sources ?? []).filter(
    (s) => s.plugin_id !== pluginId && s.id !== `plugin-${pluginId}`,
  );
}

export async function pluginsUpdateConfig(
  pluginId: string,
  enabled: boolean,
  cli: CliPluginSpec | null,
): Promise<InstalledPlugin> {
  if (isTauriRuntime()) {
    return invoke<InstalledPlugin>('plugins_update_config', { pluginId, enabled, cli });
  }
  const existing = demoInstalledPlugins.get(pluginId);
  if (!existing) throw new Error(`Plugin « ${pluginId} » introuvable.`);
  existing.enabled = enabled;
  if (cli) existing.manifest.cli = structuredClone(cli);
  syncDemoCliSource(existing.manifest, enabled);
  return structuredClone(existing);
}

export async function pluginsTest(pluginId: string): Promise<InstanceDiagnostic> {
  if (isTauriRuntime()) {
    return invoke<InstanceDiagnostic>('plugins_test', { pluginId });
  }
  const existing = demoInstalledPlugins.get(pluginId);
  const bin = existing?.manifest.cli?.binary ?? pluginId;
  return {
    reachable: true,
    competent_ready: true,
    total_ready_models: 1,
    competent_ready_models: [`cli:${bin}`],
    available_models: [`cli:${bin}`],
    error: null,
  };
}

