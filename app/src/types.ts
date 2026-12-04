export type RouterAvailability =
  | 'primary_local_ready'
  | 'backup_server_active'
  | 'offline_or_exhausted';

export type EndpointSource = 'primary_local' | 'backup_server';

export interface GitAuthor {
  name: string;
  email: string;
}

export interface FreeLlmInstanceConfig {
  base_url: string;
  api_key: string;
  enabled: boolean;
  timeout_ms: number;
}

export interface CompetencyPolicy {
  default_model: string;
  preferred_model_patterns: string[];
  min_ready_models: number;
}

export type LlmSourceKind = 'http_api' | 'cli_plugin';

export interface ExternalLlmSource {
  id: string;
  name: string;
  kind?: LlmSourceKind;
  base_url: string;
  api_key: string;
  model_override?: string | null;
  preferred_models?: string[];
  plugin_id?: string | null;
  cli_binary?: string | null;
  cli_args?: string[];
  cli_model_flag?: string | null;
  cli_version_args?: string[];
  cli_stdin?: boolean;
  enabled: boolean;
  timeout_ms: number;
}

export interface FailoverRouterConfig {
  primary_local: FreeLlmInstanceConfig;
  backup_server: FreeLlmInstanceConfig | null;
  external_sources?: ExternalLlmSource[];
  competency: CompetencyPolicy;
  primary_cooldown_secs: number;
}

export interface VoiceCommandConfig {
  wake_word: string;
  language: string;
  use_llm_transcription?: boolean;
}

export interface AgentConfig {
  model: string;
  max_tool_turns: number;
  temperature: number;
}

export type SyncBackendKind =
  | 'local_only'
  | 'git_remote'
  | 'ftp_backup'
  | 'sftp_backup'
  | 'google_drive_backup'
  | 'obsidian_vault';

export interface GitRemoteConfig {
  remote_url: string;
  branch: string;
  auto_push: boolean;
  auth_token?: string | null;
}

export interface BackupTargetConfig {
  id: string;
  name: string;
  kind: SyncBackendKind;
  endpoint: string;
  remote_dir: string;
  enabled: boolean;
  username?: string | null;
  secret?: string | null;
}

export interface SyncConfig {
  primary_mode: SyncBackendKind;
  git_remote: GitRemoteConfig | null;
  backup_targets: BackupTargetConfig[];
  wifi_only: boolean;
  source_of_truth?: string | null;
}

export interface DesktopSettings {
  minimize_to_tray: boolean;
  dictaphone_shortcut?: string;
}

export interface AppConfig {
  vault_path: string;
  git_author: GitAuthor;
  llm: FailoverRouterConfig;
  voice: VoiceCommandConfig;
  agent: AgentConfig;
  sync: SyncConfig;
  desktop?: DesktopSettings;
}

export interface AppStatus {
  version: string;
  platform: string;
  vault_path: string;
  llm_status: RouterAvailability;
  llm_enabled_sources?: number;
  llm_ready_sources?: number;
  sync_mode: string;
  inbox_count: number;
  pending_proposals_count: number;
}

export interface InstanceDiagnostic {
  reachable: boolean;
  competent_ready: boolean;
  total_ready_models: number;
  competent_ready_models: string[];
  available_models?: string[];
  error: string | null;
}

export interface NamedInstanceDiagnostic {
  id: string;
  name: string;
  base_url: string;
  diagnostic: InstanceDiagnostic;
}

export interface LlmProbeReport {
  primary: InstanceDiagnostic;
  backup: InstanceDiagnostic | null;
  externals: NamedInstanceDiagnostic[];
  availability: RouterAvailability;
}

export interface DictationSegment {
  text: string;
  theme: string | null;
  target_doc: string | null;
  section_hint: string | null;
}

export type VoiceCommand =
  | { type: 'set_theme'; value: string }
  | { type: 'new_document'; value: string }
  | { type: 'append_to_document'; value: string }
  | { type: 'new_section'; value: string }
  | { type: 'cancel_last' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'stop_and_process' };

export type SessionStatus = 'recording' | 'paused' | 'finished';

export interface DictationSession {
  config: VoiceCommandConfig;
  status: SessionStatus;
  current_theme: string | null;
  current_target_doc: string | null;
  requested_new_doc: string | null;
  current_section_hint: string | null;
  segments: DictationSegment[];
  directives_log: VoiceCommand[];
}

export type SessionEvent =
  | { event: 'command_accepted'; command: VoiceCommand; haptic: string }
  | { event: 'dictation_appended'; text: string }
  | { event: 'ignored_while_paused' }
  | { event: 'already_finished' };

export interface UtteranceStepResponse {
  event: SessionEvent;
  session: DictationSession;
}

export type VaultOperation =
  | { op: 'create_dir'; relative_path: string }
  | {
      op: 'create_doc';
      relative_path: string;
      title: string;
      content_markdown: string;
      tags: string[];
    }
  | { op: 'append_to_doc'; relative_path: string; markdown_chunk: string }
  | {
      op: 'insert_under_heading';
      relative_path: string;
      heading: string;
      markdown_chunk: string;
    }
  | { op: 'update_frontmatter_tags'; relative_path: string; add_tags: string[] };

export interface ClassificationProposal {
  proposal_id: string;
  summary: string;
  target_theme: string | null;
  cleaned_markdown: string;
  operations: VaultOperation[];
  source_endpoint: EndpointSource | null;
  routed_via: string | null;
  inbox_source_path: string | null;
}

export interface DiffLine {
  kind: 'context' | 'added' | 'removed';
  text: string;
}

export interface OperationPreview {
  relative_path: string;
  action_label: string;
  existed_before: boolean;
  diff_lines: DiffLine[];
}

export interface ProposalPreview {
  proposal_id: string;
  summary: string;
  target_theme: string | null;
  operations: OperationPreview[];
}

export interface PendingProposalBundle {
  proposal: ClassificationProposal;
  preview: ProposalPreview;
}

export type OrganizeOutcome =
  | { outcome: 'proposal_ready'; proposal: ClassificationProposal }
  | { outcome: 'queued_in_inbox'; relative_path: string; reason: string };

export interface FinishSessionResponse {
  outcome: OrganizeOutcome;
  preview: ProposalPreview | null;
}

export interface GitCommitSummary {
  oid: string;
  short_oid: string;
  message: string;
  author: string;
  timestamp: string;
}

export interface ApplyProposalReport {
  proposal_id: string;
  applied_paths: string[];
  commits: GitCommitSummary[];
  deleted_inbox_path: string | null;
}

export type VaultEntryKind = 'directory' | 'markdown_file' | 'other_file';

export interface VaultEntry {
  relative_path: string;
  name: string;
  kind: VaultEntryKind;
}

export interface NoteFrontmatter {
  id: string;
  title: string;
  theme: string | null;
  tags: string[];
  created_at: string;
  updated_at: string;
  source: 'voice' | 'manual' | 'imported';
}

export interface NoteDocument {
  relative_path: string;
  frontmatter: NoteFrontmatter | null;
  body: string;
}

export interface SearchQuery {
  text: string | null;
  theme: string | null;
  tag: string | null;
  limit: number;
}

export interface SearchHit {
  relative_path: string;
  title: string;
  theme: string | null;
  tags: string[];
  snippet: string;
  score: number;
}

export interface SyncConflict {
  relative_path: string;
  conflict_copy_path: string;
}

export interface SyncReport {
  backend: SyncBackendKind;
  pulled_files: number;
  pushed_files: number;
  conflicts: SyncConflict[];
  synced_at: string;
}

export interface MultiSyncReport {
  primary: SyncReport | null;
  backups: SyncReport[];
  warnings: string[];
}

export interface ConflictDetail {
  relative_path: string;
  conflict_copy_path: string;
  local_content: string;
  remote_content: string;
}

export type ConflictResolution =
  | { strategy: 'keep_local' }
  | { strategy: 'keep_remote' }
  | { strategy: 'replace_with_merged'; merged_markdown: string };

export type WorkflowTrigger =
  | { type: 'voice_command'; phrase_pattern: string }
  | { type: 'note_created'; theme_filter: string | null }
  | { type: 'manual' };

export type WorkflowActionKind =
  | { kind: 'search_vault'; query_template: string; theme_filter?: string | null }
  | { kind: 'list_pending_tasks'; theme_filter?: string | null }
  | { kind: 'append_note'; relative_path: string; template: string }
  | {
      kind: 'llm_prompt';
      model: string;
      system_prompt?: string | null;
      prompt_template: string;
    }
  | { kind: 'speak_tts'; text_template: string }
  | { kind: 'android_notify'; title: string; body_template: string }
  | {
      kind: 'http_webhook';
      url: string;
      method: string;
      body_template?: string | null;
      headers?: Record<string, string>;
    };

export interface WorkflowStep {
  id: string;
  depends_on: string[];
  action: WorkflowActionKind;
}

export interface WorkflowDefinition {
  id: string;
  name: string;
  enabled: boolean;
  trigger: WorkflowTrigger;
  steps: WorkflowStep[];
}

export interface WorkflowCatalogResponse {
  saved: WorkflowDefinition[];
  templates: WorkflowDefinition[];
}

export interface StepExecutionResult {
  step_id: string;
  output: string;
}

export interface NotificationEffect {
  title: string;
  body: string;
}

export interface WorkflowRunReport {
  workflow_id: string;
  workflow_name: string;
  succeeded: boolean;
  steps: StepExecutionResult[];
  spoken_responses: string[];
  notifications: NotificationEffect[];
  error: string | null;
}

export interface AssistantReply {
  answer_text: string;
  spoken_summary: string;
  source_endpoint: EndpointSource | null;
  routed_via: string | null;
  referenced_paths: string[];
  triggered_workflow_id: string | null;
}

export interface SemanticIndexReport {
  total_indexed: number;
  updated_count: number;
}

export interface SemanticSearchHit {
  relative_path: string;
  title: string;
  snippet: string;
  similarity: number;
}

export interface ModelUsageStats {
  model: string;
  endpoint: EndpointSource;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  audio_bytes: number;
  rate_limit_errors: number;
  other_errors: number;
  last_used_at: string | null;
}

export interface LlmUsageSummary {
  total_requests: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  total_tokens: number;
  total_failovers: number;
  total_rate_limits: number;
  by_model: ModelUsageStats[];
  updated_at: string | null;
}

export interface SavedAudioCapture {
  audio_file_path: string;
  mime_type: string;
  size_bytes: number;
}

export interface AiCleanedCapture {
  raw_transcript: string;
  cleaned_markdown: string;
  suggested_title: string;
  suggested_theme: string | null;
  suggested_tags: string[];
  endpoint_used: EndpointSource;
  model_used: string;
}

export interface StoreCaptureRequest {
  theme: string;
  title: string;
  markdown_body: string;
  tags: string[];
  audio_file_path: string | null;
  keep_audio_file: boolean;
  source?: 'voice' | 'manual' | 'imported';
}

export interface StoredCaptureReport {
  note_path: string;
  theme: string;
  created_theme: boolean;
  saved_audio_path: string | null;
}

export interface ImportedDocument {
  title: string;
  source_label: string;
  detected_kind: string;
  raw_content: string;
  cleaned_content: string;
  removed_chrome_blocks: number;
  summary: string;
}

export interface VaultAudioData {
  relative_path: string;
  absolute_path: string;
  mime_type: string;
  size_bytes: number;
  base64: string;
}

export type DockerControlAction = 'start' | 'stop' | 'restart' | 'update' | 'remove';

export interface DockerFreeLlmStatus {
  supported: boolean;
  docker_installed: boolean;
  docker_version: string | null;
  docker_running: boolean;
  compose_available: boolean;
  compose_dir: string;
  compose_exists: boolean;
  container_exists: boolean;
  container_running: boolean;
  container_status: string;
  image: string;
  port: number;
  host_bind: string;
  api_base_url: string;
  dashboard_url: string;
  api_healthy: boolean;
  error: string | null;
}

export interface DockerActionReport {
  status: DockerFreeLlmStatus;
  output: string;
  updated_config: AppConfig | null;
}

export interface UpdateInfo {
  current_version: string;
  latest_version: string;
  update_available: boolean;
  release_url: string;
  release_notes: string;
  asset_name: string | null;
  asset_url: string | null;
  asset_size: number | null;
  sha256: string | null;
}

export interface InstallUpdateResult {
  action: 'windows_installer_launched' | 'android_install_apk' | 'downloaded' | string;
  file_path: string | null;
  message: string;
}

export interface CliPluginSpec {
  binary: string;
  args: string[];
  model_flag: string | null;
  version_args: string[];
  pass_prompt_via_stdin: boolean;
  default_model: string;
  timeout_ms: number;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  category: string;
  install_hint: string | null;
  cli: CliPluginSpec | null;
}

export interface InstalledPlugin {
  manifest: PluginManifest;
  enabled: boolean;
  installed_at: string;
  source_url: string | null;
  linked_source_id: string | null;
}

export interface PluginCatalogEntry {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  category: string;
  manifest_url: string;
  installed: boolean;
  installed_version: string | null;
  install_hint: string | null;
  default_binary: string | null;
}

export interface PluginsOverview {
  installed: InstalledPlugin[];
  catalog: PluginCatalogEntry[];
  registry_online: boolean;
}

