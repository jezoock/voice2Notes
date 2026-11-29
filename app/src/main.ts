import 'dot-stash/dist/css/default.css';
import './styles/main.scss';
import type {} from 'dot-stash';
import { listen } from '@tauri-apps/api/event';
import {
  approveProposal,
  assistantAsk,
  discardTempAudioCapture,
  feedDictationUtterance,
  finishAndOrganizeWithAudio,
  getAppStatus,
  getConfig,
  getLlmUsage,
  isTauriRuntime,
  listPendingProposals,
  openVaultInExplorer,
  pickVaultFolder,
  previewEditedProposal,
  probeLlmInstances,
  probeSingleLlmSource,
  processCapturedRecordingWithAi,
  processInboxDrafts,
  rejectProposal,
  resetLlmUsage,
  saveConfig,
  saveTempAudioCapture,
  semanticReindex,
  semanticSearch,
  startDictationSession,
  storeCapturedRecording,
  syncAiMergeConflict,
  syncListConflicts,
  syncNow,
  syncResolveConflict,
  vaultCommitDiff,
  vaultCreateDir,
  vaultCreateNote,
  vaultDeleteEntry,
  vaultFileHistory,
  vaultListDir,
  vaultReadAudioFile,
  vaultReadNote,
  vaultRenameOrMove,
  vaultRestoreNote,
  vaultSearch,
  vaultUpdateNote,
  workflowDelete,
  workflowList,
  workflowRun,
  workflowSave,
} from './services/tauri-bridge';
import {
  base64ToObjectUrl,
  DesktopAudioRecorder,
  formatMicrophoneError,
  isMediaRecorderSupported,
} from './services/audio-recorder';
import {
  getNativeRecorderStatus,
  openAndroidShortcutSettings,
  speakText,
  startNativeListening,
  stopNativeListening,
  subscribeNativeVoiceEvents,
  triggerNativeHaptic,
} from './services/voice-native';
import type {
  AppConfig,
  AppStatus,
  AssistantReply,
  ClassificationProposal,
  ConflictDetail,
  DictationSession,
  ExternalLlmSource,
  GitCommitSummary,
  InstanceDiagnostic,
  LlmProbeReport,
  LlmUsageSummary,
  MultiSyncReport,
  NoteDocument,
  PendingProposalBundle,
  RouterAvailability,
  SearchHit,
  SemanticIndexReport,
  SemanticSearchHit,
  VaultEntry,
  WorkflowDefinition,
  WorkflowRunReport,
} from './types';
import { escapeHtml } from './utils/html';
import { bindAssistantEvents, renderAssistantView } from './views/assistant';
import {
  bindDictaphoneEvents,
  formatDuration,
  renderDictaphoneView,
  type CapturedRecordingDraft,
} from './views/dictaphone';
import {
  bindExplorerEvents,
  extractLinkedAudioPath,
  renderExplorerView,
  type EditorTab,
  type OpenVaultAudio,
} from './views/explorer';
import { bindProposalsEvents, renderProposalsView } from './views/proposals';
import { bindSettingsEvents, renderSettingsView } from './views/settings';

function showFatalError(title: string, detail: unknown): void {
  const root = document.querySelector<HTMLDivElement>('#app');
  if (!root) return;
  const msg = detail instanceof Error ? `${detail.message}\n${detail.stack ?? ''}` : String(detail);
  const existing = root.querySelector('#v2n-fatal-banner');
  if (existing) {
    existing.textContent = `${title}: ${msg}`;
    return;
  }
  const banner = document.createElement('pre');
  banner.id = 'v2n-fatal-banner';
  banner.style.cssText =
    'margin:1rem;padding:0.85rem;border:1px solid #dc2626;border-radius:0.5rem;background:#fee2e2;color:#991b1b;white-space:pre-wrap;font-size:0.85rem;';
  banner.textContent = `${title}\n${msg}`;
  root.prepend(banner);
}

window.addEventListener('error', (ev) => {
  showFatalError('Erreur interface voice2Notes', ev.error ?? ev.message);
});

window.addEventListener('unhandledrejection', (ev) => {
  console.error('Promesse rejetée non gérée :', ev.reason);
});

type ViewId = 'dictaphone' | 'proposals' | 'explorer' | 'assistant' | 'settings';
type ToastVariant = 'default' | 'success' | 'warning' | 'error';

interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

interface GlobalState {
  activeView: ViewId;
  status: AppStatus | null;
  config: AppConfig | null;
  configError: string | null;
  llmUsage: LlmUsageSummary | null;
  session: DictationSession | null;
  isRecording: boolean;
  recordingElapsedSec: number;
  capturedRecording: CapturedRecordingDraft | null;
  existingThemes: string[];
  analyzing: boolean;
  dictaphoneError: string | null;
  proposals: PendingProposalBundle[];
  busyProposalId: string | null;
  editingProposalId: string | null;
  currentDir: string | null;
  entries: VaultEntry[];
  searchText: string;
  searchHits: SearchHit[] | null;
  openNote: NoteDocument | null;
  openAudio: OpenVaultAudio | null;
  linkedAudio: OpenVaultAudio | null;
  editorTab: EditorTab;
  fileHistory: GitCommitSummary[];
  selectedDiff: { oid: string; patch: string } | null;
  creatingKind: 'dir' | 'note' | null;
  movingEntry: VaultEntry | null;
  conflicts: ConflictDetail[];
  activeConflict: ConflictDetail | null;
  aiMergedDraft: string | null;
  mergingConflict: boolean;
  assistantQuestion: string;
  assistantAsking: boolean;
  assistantAutoSpeak: boolean;
  assistantReplies: Array<{ question: string; reply: AssistantReply }>;
  semanticQuery: string;
  semanticHits: SemanticSearchHit[];
  semanticReport: SemanticIndexReport | null;
  reindexing: boolean;
  savedWorkflows: WorkflowDefinition[];
  workflowTemplates: WorkflowDefinition[];
  runningWorkflowId: string | null;
  lastRunReport: WorkflowRunReport | null;
  creatingWorkflow: boolean;
  probeReport: LlmProbeReport | null;
  singleProbes: Record<string, InstanceDiagnostic>;
  probingSourceId: string | null;
  probing: boolean;
  savingSettings: boolean;
  syncing: boolean;
  lastSyncReport: MultiSyncReport | null;
}

const state: GlobalState = {
  activeView: 'dictaphone',
  status: null,
  config: null,
  configError: null,
  llmUsage: null,
  session: null,
  isRecording: false,
  recordingElapsedSec: 0,
  capturedRecording: null,
  existingThemes: [],
  analyzing: false,
  dictaphoneError: null,
  proposals: [],
  busyProposalId: null,
  editingProposalId: null,
  currentDir: null,
  entries: [],
  searchText: '',
  searchHits: null,
  openNote: null,
  openAudio: null,
  linkedAudio: null,
  editorTab: 'edit',
  fileHistory: [],
  selectedDiff: null,
  creatingKind: null,
  movingEntry: null,
  conflicts: [],
  activeConflict: null,
  aiMergedDraft: null,
  mergingConflict: false,
  assistantQuestion: '',
  assistantAsking: false,
  assistantAutoSpeak: true,
  assistantReplies: [],
  semanticQuery: '',
  semanticHits: [],
  semanticReport: null,
  reindexing: false,
  savedWorkflows: [],
  workflowTemplates: [],
  runningWorkflowId: null,
  lastRunReport: null,
  creatingWorkflow: false,
  probeReport: null,
  singleProbes: {},
  probingSourceId: null,
  probing: false,
  savingSettings: false,
  syncing: false,
  lastSyncReport: null,
};

let nativeVoiceSupported = false;
const desktopRecorder = new DesktopAudioRecorder();
let recordingTimerId: number | null = null;
let recordingStartedAtMs = 0;
let stoppingRecording = false;
let shellMounted = false;
let lastRenderedView: ViewId = 'dictaphone';
let activeConfirmResolve: ((confirmed: boolean) => void) | null = null;
let railCollapsed = false;
let activeTheme: 'dark' | 'light' = 'dark';

try {
  railCollapsed = localStorage.getItem('v2n-rail-collapsed') === '1';
  const savedTheme = localStorage.getItem('v2n-theme');
  activeTheme = savedTheme === 'light' ? 'light' : 'dark';
} catch {
  // Ignore storage restrictions
}
document.documentElement.setAttribute('data-theme', activeTheme);

function isDesktopPlatform(): boolean {
  if (state.status?.platform) {
    return state.status.platform !== 'android' && state.status.platform !== 'ios';
  }
  return !nativeVoiceSupported;
}

function badgeForAvailability(avail: RouterAvailability | null): {
  type: 'success' | 'warning' | 'neutral';
  text: string;
} {
  switch (avail) {
    case 'primary_local_ready':
      return { type: 'success', text: 'IA : Local' };
    case 'backup_server_active':
      return { type: 'warning', text: 'IA : Backup' };
    case 'offline_or_exhausted':
      return { type: 'neutral', text: 'IA : Hors-ligne' };
    default:
      return { type: 'neutral', text: 'IA : Vérification…' };
  }
}

function showToast(message: string, variant: ToastVariant = 'default'): void {
  const toaster = document.querySelector<HTMLDsToasterElement>('#v2n-toaster');
  if (!toaster) return;
  toaster.mods = variant === 'default' ? [] : [variant];
  toaster.messages = [message];
  void toaster.displayToast();
}

function closeConfirmDialog(confirmed: boolean): void {
  const overlay = document.querySelector<HTMLDivElement>('#v2n-confirm-overlay');
  if (overlay) {
    overlay.hidden = true;
  }
  const resolver = activeConfirmResolve;
  activeConfirmResolve = null;
  resolver?.(confirmed);
}

function confirmAction(opts: ConfirmOptions): Promise<boolean> {
  if (activeConfirmResolve) {
    closeConfirmDialog(false);
  }
  const overlay = document.querySelector<HTMLDivElement>('#v2n-confirm-overlay');
  const titleEl = document.querySelector<HTMLElement>('#v2n-confirm-title');
  const msgEl = document.querySelector<HTMLElement>('#v2n-confirm-message');
  const okBtn = document.querySelector<HTMLButtonElement>('#v2n-confirm-ok');
  const cancelBtn = document.querySelector<HTMLButtonElement>('#v2n-confirm-cancel');

  if (!overlay || !titleEl || !msgEl || !okBtn || !cancelBtn) {
    return Promise.resolve(window.confirm(`${opts.title}\n\n${opts.message}`));
  }

  titleEl.textContent = opts.title;
  msgEl.textContent = opts.message;
  okBtn.textContent = opts.confirmLabel ?? 'Confirmer';
  cancelBtn.textContent = opts.cancelLabel ?? 'Annuler';
  okBtn.className = `v2n-icon-btn ${opts.danger ? 'v2n-icon-btn--danger' : 'v2n-icon-btn--primary'}`;
  overlay.hidden = false;
  cancelBtn.focus();

  return new Promise<boolean>((resolve) => {
    activeConfirmResolve = resolve;
  });
}

function revokeObjectUrlSafe(url: string | null | undefined): void {
  if (!url) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore
  }
}

function clearOpenAudio(): void {
  revokeObjectUrlSafe(state.openAudio?.previewUrl);
  state.openAudio = null;
}

function clearLinkedAudio(): void {
  revokeObjectUrlSafe(state.linkedAudio?.previewUrl);
  state.linkedAudio = null;
}

function revokePreviewUrl(draft: CapturedRecordingDraft | null): void {
  revokeObjectUrlSafe(draft?.audioPreviewUrl);
}

async function refreshStatus(): Promise<void> {
  try {
    state.status = await getAppStatus();
  } catch {
    // Garde le dernier statut connu
  }
  updateShellChrome();
}

function navigateToView(target: ViewId): void {
  state.activeView = target;
  const sidebar = document.querySelector<HTMLDsSidebarElement>('#v2n-sidebar');
  void sidebar?.hide();

  if (target === 'explorer') {
    void loadExplorerDir(state.currentDir);
  } else if (target === 'proposals') {
    void loadProposals();
  } else if (target === 'assistant') {
    void loadWorkflows();
  } else if (target === 'settings') {
    void loadSettingsData();
  } else {
    render();
  }
}

async function loadExplorerDir(relDir: string | null): Promise<void> {
  state.currentDir = relDir;
  state.searchHits = null;
  state.creatingKind = null;
  state.movingEntry = null;
  try {
    const [entries, conflicts] = await Promise.all([vaultListDir(relDir), syncListConflicts()]);
    state.entries = entries;
    state.conflicts = conflicts;
  } catch (err) {
    showToast(`Erreur explorateur : ${String(err)}`, 'error');
    state.entries = [];
  }
  render();
}

async function loadLinkedAudioForNote(relPath: string): Promise<void> {
  clearLinkedAudio();
  state.linkedAudio = {
    relativePath: relPath,
    absolutePath: '',
    mimeType: '',
    sizeBytes: 0,
    previewUrl: null,
    loading: true,
    error: null,
  };
  render();

  try {
    const data = await vaultReadAudioFile(relPath);
    if (state.linkedAudio?.relativePath !== relPath) return;
    const previewUrl = base64ToObjectUrl(data.base64, data.mime_type);
    state.linkedAudio = {
      relativePath: data.relative_path,
      absolutePath: data.absolute_path,
      mimeType: data.mime_type,
      sizeBytes: data.size_bytes,
      previewUrl,
      loading: false,
      error: null,
    };
  } catch (err) {
    if (state.linkedAudio?.relativePath !== relPath) return;
    state.linkedAudio = {
      relativePath: relPath,
      absolutePath: '',
      mimeType: '',
      sizeBytes: 0,
      previewUrl: null,
      loading: false,
      error: String(err),
    };
  }
  render();
}

async function openAudioByPath(relPath: string): Promise<void> {
  state.activeView = 'explorer';
  state.openNote = null;
  state.activeConflict = null;
  clearLinkedAudio();
  clearOpenAudio();
  state.openAudio = {
    relativePath: relPath,
    absolutePath: '',
    mimeType: '',
    sizeBytes: 0,
    previewUrl: null,
    loading: true,
    error: null,
  };
  render();

  try {
    const data = await vaultReadAudioFile(relPath);
    if (state.openAudio?.relativePath !== relPath) return;
    const previewUrl = base64ToObjectUrl(data.base64, data.mime_type);
    state.openAudio = {
      relativePath: data.relative_path,
      absolutePath: data.absolute_path,
      mimeType: data.mime_type,
      sizeBytes: data.size_bytes,
      previewUrl,
      loading: false,
      error: null,
    };
  } catch (err) {
    if (state.openAudio?.relativePath !== relPath) return;
    state.openAudio = {
      relativePath: relPath,
      absolutePath: '',
      mimeType: '',
      sizeBytes: 0,
      previewUrl: null,
      loading: false,
      error: String(err),
    };
  }
  render();
}

async function openNoteByPath(relPath: string): Promise<void> {
  try {
    const [doc, history] = await Promise.all([
      vaultReadNote(relPath),
      vaultFileHistory(relPath, 20),
    ]);
    clearOpenAudio();
    clearLinkedAudio();
    state.activeView = 'explorer';
    state.openNote = doc;
    state.fileHistory = history;
    state.editorTab = window.innerWidth >= 960 ? 'split' : 'edit';
    state.selectedDiff = null;
    state.activeConflict = null;
    render();

    const linkedAudioRel = extractLinkedAudioPath(doc.body);
    if (linkedAudioRel) {
      void loadLinkedAudioForNote(linkedAudioRel);
    }
  } catch (err) {
    showToast(`Impossible d'ouvrir : ${String(err)}`, 'error');
  }
}

async function handleTranscribeVaultAudio(relPath: string): Promise<void> {
  try {
    const [data, themes] = await Promise.all([vaultReadAudioFile(relPath), refreshThemes()]);
    const previewUrl = base64ToObjectUrl(data.base64, data.mime_type);
    const baseName =
      relPath
        .split('/')
        .pop()
        ?.replace(/\.[^.]+$/, '') ?? 'Note vocale';

    revokePreviewUrl(state.capturedRecording);
    state.capturedRecording = {
      audioFilePath: data.absolute_path,
      audioPreviewUrl: previewUrl,
      sourceVaultRelPath: data.relative_path,
      mimeType: data.mime_type,
      durationMs: 0,
      sizeBytes: data.size_bytes,
      rawTranscript: '',
      cleanedMarkdown: '',
      title: baseName,
      selectedTheme: themes[0] ?? '__new__',
      newThemeName: '',
      tags: [],
      mode: 'ai_cleaned',
      keepAudioFile: true,
      processingAi: false,
      saving: false,
      aiModelUsed: null,
      aiEndpointUsed: null,
      error: null,
    };
    state.activeView = 'dictaphone';
    render();
    void handleCleanCapturedWithAi();
  } catch (err) {
    showToast(`Impossible de charger l'audio : ${String(err)}`, 'error');
  }
}

async function loadProposals(): Promise<void> {
  try {
    state.proposals = await listPendingProposals();
  } catch (err) {
    showToast(`Erreur propositions : ${String(err)}`, 'error');
  }
  await refreshStatus();
  render();
}

async function loadWorkflows(): Promise<void> {
  try {
    const catalog = await workflowList();
    state.savedWorkflows = catalog.saved;
    state.workflowTemplates = catalog.templates;
  } catch (err) {
    showToast(`Erreur workflows : ${String(err)}`, 'error');
  }
  render();
}

async function handleSyncNow(): Promise<void> {
  state.syncing = true;
  updateShellChrome();
  try {
    const report = await syncNow();
    state.lastSyncReport = report;
    state.conflicts = await syncListConflicts();
    if (state.activeView === 'explorer') {
      await loadExplorerDir(state.currentDir);
    }
    const conflictCount = state.conflicts.length;
    showToast(
      conflictCount > 0
        ? `Synchro terminée avec ${conflictCount} conflit(s) à résoudre`
        : 'Synchronisation Git & backups terminée',
      conflictCount > 0 ? 'warning' : 'success',
    );
  } catch (err) {
    showToast(`Erreur synchro : ${String(err)}`, 'error');
  } finally {
    state.syncing = false;
    render();
  }
}

function extractThemeNames(rootEntries: VaultEntry[]): string[] {
  return rootEntries
    .filter(
      (e) =>
        e.kind === 'directory' &&
        !e.name.startsWith('.') &&
        e.name !== '_inbox' &&
        e.name !== '_recordings',
    )
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }));
}

async function refreshThemes(): Promise<string[]> {
  try {
    const rootEntries = await vaultListDir(null);
    state.existingThemes = extractThemeNames(rootEntries);
  } catch {
    // Garde la liste connue
  }
  return state.existingThemes;
}

async function refreshLlmUsage(): Promise<void> {
  try {
    state.llmUsage = await getLlmUsage();
  } catch {
    // Ignore
  }
}

async function loadSettingsData(): Promise<void> {
  state.configError = null;
  const [cfgRes, usageRes] = await Promise.allSettled([getConfig(), getLlmUsage()]);
  if (cfgRes.status === 'fulfilled') {
    state.config = cfgRes.value;
  } else {
    state.configError = String(cfgRes.reason);
  }
  if (usageRes.status === 'fulfilled') {
    state.llmUsage = usageRes.value;
  }
  render();
}

function updateMicMeter(level01: number): void {
  const fill = document.querySelector<HTMLDivElement>('#v2n-mic-meter-fill');
  if (!fill) return;
  const pct = Math.max(6, Math.min(100, Math.round(level01 * 100)));
  fill.style.width = `${pct}%`;
}

function startRecordingTimer(): void {
  stopRecordingTimer();
  recordingStartedAtMs = Date.now();
  state.recordingElapsedSec = 0;
  recordingTimerId = window.setInterval(() => {
    if (!state.isRecording) {
      stopRecordingTimer();
      return;
    }
    state.recordingElapsedSec = Math.floor((Date.now() - recordingStartedAtMs) / 1000);
    // Mise à jour ciblée du chrono uniquement : aucun re-rendu destructif du DOM !
    const timerEl = document.querySelector<HTMLElement>('#v2n-record-timer');
    if (timerEl) {
      timerEl.textContent = formatDuration(state.recordingElapsedSec);
    }
  }, 500);
}

function stopRecordingTimer(): void {
  if (recordingTimerId !== null) {
    window.clearInterval(recordingTimerId);
    recordingTimerId = null;
  }
}

function defaultCaptureTitle(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `Note vocale ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}h${pad(now.getMinutes())}`;
}

async function openPostRecordingWizard(opts: {
  audioFilePath: string | null;
  audioPreviewUrl: string | null;
  mimeType: string | null;
  durationMs: number;
  sizeBytes: number;
}): Promise<void> {
  const themes = await refreshThemes();
  const rawSegments = (state.session?.segments ?? []).map((s) => s.text.trim()).filter(Boolean);
  const rawTranscript = rawSegments.join('\n');

  if (!opts.audioFilePath && !rawTranscript) {
    state.session = null;
    render();
    showToast('Enregistrement arrêté (aucune donnée capturée)', 'warning');
    return;
  }

  const dictatedTheme = state.session?.current_theme?.trim() ?? '';
  let selectedTheme = themes[0] ?? '__new__';
  let newThemeName = '';
  if (dictatedTheme) {
    const matched = themes.find((t) => t.toLowerCase() === dictatedTheme.toLowerCase());
    if (matched) {
      selectedTheme = matched;
    } else {
      selectedTheme = '__new__';
      newThemeName = dictatedTheme;
    }
  }

  revokePreviewUrl(state.capturedRecording);
  state.capturedRecording = {
    audioFilePath: opts.audioFilePath,
    audioPreviewUrl: opts.audioPreviewUrl,
    sourceVaultRelPath: null,
    mimeType: opts.mimeType,
    durationMs: opts.durationMs,
    sizeBytes: opts.sizeBytes,
    rawTranscript,
    cleanedMarkdown: rawTranscript,
    title: defaultCaptureTitle(),
    selectedTheme,
    newThemeName,
    tags: [],
    mode: 'choose',
    keepAudioFile: Boolean(opts.audioFilePath),
    processingAi: false,
    saving: false,
    aiModelUsed: null,
    aiEndpointUsed: null,
    error: null,
  };
  render();
  showToast('Enregistrement terminé — choisis comment le traiter', 'success');
}

async function handleToggleRecord(): Promise<void> {
  if (state.isRecording) {
    if (stoppingRecording) return;
    stoppingRecording = true;
    state.isRecording = false;
    stopRecordingTimer();
    render();

    try {
      let audioFilePath: string | null = null;
      let audioPreviewUrl: string | null = null;
      let mimeType: string | null = null;
      let durationMs = Math.max(0, Date.now() - recordingStartedAtMs);
      let sizeBytes = 0;

      if (nativeVoiceSupported) {
        try {
          const stopRes = await stopNativeListening();
          audioFilePath = stopRes.audioFilePath ?? null;
          mimeType = audioFilePath ? 'audio/mp4' : null;
          if (stopRes.durationMs > 0) durationMs = stopRes.durationMs;
        } catch (err) {
          state.dictaphoneError = `Arrêt micro natif : ${String(err)}`;
        }
      } else if (desktopRecorder.isRecording) {
        const recorded = await desktopRecorder.stop();
        if (recorded) {
          audioPreviewUrl = recorded.previewUrl;
          mimeType = recorded.mimeType;
          durationMs = recorded.durationMs;
          sizeBytes = recorded.sizeBytes;
          try {
            const saved = await saveTempAudioCapture(recorded.base64, recorded.mimeType);
            audioFilePath = saved.audio_file_path;
            sizeBytes = saved.size_bytes;
          } catch (err) {
            state.dictaphoneError = `Sauvegarde audio temporaire : ${String(err)}`;
          }
        }
      }

      await openPostRecordingWizard({
        audioFilePath,
        audioPreviewUrl,
        mimeType,
        durationMs,
        sizeBytes,
      });
    } finally {
      stoppingRecording = false;
      render();
    }
    return;
  }

  // Démarrage d'un nouvel enregistrement
  state.dictaphoneError = null;
  revokePreviewUrl(state.capturedRecording);
  state.capturedRecording = null;

  try {
    state.session = await startDictationSession();
  } catch (err) {
    state.dictaphoneError = `Impossible d'ouvrir la session : ${String(err)}`;
    render();
    return;
  }

  if (nativeVoiceSupported) {
    state.isRecording = true;
    startRecordingTimer();
    render();
    try {
      await startNativeListening(
        state.config?.voice.language ?? 'fr',
        state.config?.voice.wake_word ?? 'Application',
        true,
        false,
      );
      showToast('Enregistrement démarré');
    } catch (err) {
      state.isRecording = false;
      stopRecordingTimer();
      state.session = null;
      state.dictaphoneError = String(err);
      render();
    }
    return;
  }

  // Windows / Desktop : capture micro silencieuse et fiable via MediaRecorder + VU-mètre
  if (isMediaRecorderSupported()) {
    try {
      await desktopRecorder.start({
        onLevel: (level) => updateMicMeter(level),
      });
      state.isRecording = true;
      startRecordingTimer();
      render();
      showToast('Enregistrement micro démarré');
      return;
    } catch (err) {
      state.dictaphoneError = formatMicrophoneError(err);
      state.session = null;
      render();
      return;
    }
  }

  state.dictaphoneError =
    'Capture microphone indisponible dans cet environnement. Tu peux saisir une note texte ci-dessous.';
  state.session = null;
  render();
}

async function handleCleanCapturedWithAi(): Promise<void> {
  const cap = state.capturedRecording;
  if (!cap) return;
  cap.mode = 'ai_cleaned';
  cap.processingAi = true;
  cap.error = null;
  render();

  try {
    const res = await processCapturedRecordingWithAi(
      cap.audioFilePath,
      cap.mimeType,
      cap.rawTranscript || null,
    );
    cap.rawTranscript = res.raw_transcript;
    cap.cleanedMarkdown = res.cleaned_markdown;
    cap.title = res.suggested_title || cap.title;
    cap.tags = res.suggested_tags;
    cap.aiModelUsed = res.model_used;
    cap.aiEndpointUsed = res.endpoint_used;

    const themes = await refreshThemes();
    if (res.suggested_theme) {
      const matched = themes.find(
        (t) => t.toLowerCase() === res.suggested_theme!.toLowerCase(),
      );
      if (matched) {
        cap.selectedTheme = matched;
        cap.newThemeName = '';
      } else {
        cap.selectedTheme = '__new__';
        cap.newThemeName = res.suggested_theme;
      }
    }
    await refreshLlmUsage();
    showToast(`Note nettoyée via ${res.model_used}`, 'success');
  } catch (err) {
    cap.error = String(err);
    await refreshLlmUsage();
  } finally {
    cap.processingAi = false;
    render();
  }
}

async function handleStoreCaptured(payload: {
  theme: string;
  title: string;
  markdownBody: string;
  keepAudioFile: boolean;
}): Promise<void> {
  const cap = state.capturedRecording;
  if (!cap) return;
  if (!payload.theme.trim()) {
    cap.error = 'Choisis un thème existant ou saisis le nom d’un nouveau thème.';
    render();
    return;
  }

  cap.saving = true;
  cap.error = null;
  render();

  try {
    const report = await storeCapturedRecording({
      theme: payload.theme,
      title: payload.title,
      markdown_body: payload.markdownBody,
      tags: cap.tags,
      audio_file_path: cap.audioFilePath,
      keep_audio_file: payload.keepAudioFile,
    });
    revokePreviewUrl(cap);
    state.capturedRecording = null;
    state.session = null;
    await refreshThemes();
    await loadExplorerDir(report.theme);
    await openNoteByPath(report.note_path);
    showToast(
      report.created_theme
        ? `Thème « ${report.theme} » créé et note enregistrée`
        : `Note enregistrée dans « ${report.theme} »`,
      'success',
    );
  } catch (err) {
    cap.error = String(err);
    cap.saving = false;
    render();
  }
}

async function handleDiscardCaptured(): Promise<void> {
  const cap = state.capturedRecording;
  if (!cap) return;

  const isExisting = Boolean(cap.sourceVaultRelPath);
  if (!isExisting) {
    const ok = await confirmAction({
      title: 'Supprimer cet enregistrement ?',
      message: 'La capture audio non enregistrée sera définitivement effacée.',
      confirmLabel: 'Supprimer',
      danger: true,
    });
    if (!ok) return;
  }

  revokePreviewUrl(cap);
  if (!isExisting) {
    try {
      await discardTempAudioCapture(cap.audioFilePath);
    } catch {
      // Ignore
    }
  }
  state.capturedRecording = null;
  state.session = null;
  render();
  showToast(isExisting ? 'Assistant fermé' : 'Enregistrement supprimé');
}

async function handleFeedUtterance(text: string): Promise<void> {
  state.dictaphoneError = null;
  const step = await feedDictationUtterance(text);
  state.session = step.session;

  if (step.event.event === 'command_accepted') {
    void triggerNativeHaptic(step.event.haptic);
    const cmd = step.event.command;
    if (cmd.type === 'set_theme') {
      showToast(`Commande : thème « ${cmd.value} »`);
    } else if (cmd.type === 'new_section') {
      showToast(`Commande : section « ${cmd.value} »`);
    } else if (cmd.type === 'cancel_last') {
      showToast('Dernier segment annulé');
    } else if (cmd.type === 'pause') {
      showToast('Dictée en pause');
    } else if (cmd.type === 'resume') {
      showToast('Dictée reprise');
    } else if (cmd.type === 'stop_and_process') {
      if (state.isRecording) {
        await handleToggleRecord();
      } else {
        await openPostRecordingWizard({
          audioFilePath: null,
          audioPreviewUrl: null,
          mimeType: null,
          durationMs: 0,
          sizeBytes: 0,
        });
      }
      return;
    }
  }
  render();
}

async function handleFinishAndOrganize(audioFilePath: string | null = null): Promise<void> {
  if (!state.session && !audioFilePath) {
    showToast('Aucun contenu à organiser', 'warning');
    return;
  }
  if (!state.session && audioFilePath) {
    state.session = await startDictationSession();
  }
  if (!state.session || (state.session.segments.length === 0 && !audioFilePath)) {
    state.session = null;
    render();
    showToast('Dictée arrêtée (aucun segment)', 'warning');
    return;
  }

  state.analyzing = true;
  state.dictaphoneError = null;
  render();

  try {
    const res = await finishAndOrganizeWithAudio(audioFilePath, Boolean(audioFilePath));
    revokePreviewUrl(state.capturedRecording);
    state.capturedRecording = null;
    state.session = null;
    await refreshLlmUsage();
    if (res.outcome.outcome === 'proposal_ready') {
      await loadProposals();
      state.activeView = 'proposals';
      render();
      showToast('Proposition de classement prête à valider', 'success');
    } else {
      await refreshStatus();
      render();
      showToast(`Hors-ligne : brouillon sauvegardé dans ${res.outcome.relative_path}`, 'warning');
    }
  } catch (err) {
    state.dictaphoneError = String(err);
    await refreshLlmUsage();
    render();
  } finally {
    state.analyzing = false;
    render();
  }
}

async function handleProcessInbox(): Promise<void> {
  state.analyzing = true;
  render();
  try {
    const bundles = await processInboxDrafts();
    await loadProposals();
    await refreshLlmUsage();
    if (bundles.length > 0) {
      state.activeView = 'proposals';
      showToast(`${bundles.length} proposition(s) générée(s) depuis _inbox/`, 'success');
    } else {
      showToast('Aucune proposition générée (vérifier FreeLLMAPI)', 'warning');
    }
  } catch (err) {
    showToast(`Erreur _inbox : ${String(err)}`, 'error');
  } finally {
    state.analyzing = false;
    render();
  }
}

async function handleOpenVaultFolder(): Promise<void> {
  try {
    await openVaultInExplorer();
  } catch (err) {
    showToast(`Impossible d'ouvrir le dossier : ${String(err)}`, 'error');
  }
}

async function handlePickVaultFolder(): Promise<void> {
  try {
    const picked = await pickVaultFolder();
    if (!picked) return;
    const input = document.querySelector<HTMLInputElement>('#v2n-vault-path-input');
    if (input) {
      input.value = picked;
    }
    if (state.config) {
      state.savingSettings = true;
      render();
      try {
        const updated: AppConfig = { ...structuredClone(state.config), vault_path: picked };
        state.config = await saveConfig(updated);
        await refreshThemes();
        await refreshStatus();
        showToast('Dossier du vault mis à jour', 'success');
      } catch (err) {
        showToast(`Dossier invalide : ${String(err)}`, 'error');
      } finally {
        state.savingSettings = false;
        render();
      }
    }
  } catch (err) {
    showToast(`Erreur sélecteur de dossier : ${String(err)}`, 'error');
  }
}

function renderActiveViewMarkup(): string {
  const aiOffline = state.status?.llm_status === 'offline_or_exhausted';
  switch (state.activeView) {
    case 'dictaphone':
      return renderDictaphoneView({
        session: state.session,
        isRecording: state.isRecording,
        elapsedSec: state.recordingElapsedSec,
        analyzing: state.analyzing,
        wakeWord: state.config?.voice.wake_word ?? 'Application',
        status: state.status,
        audioCaptureSupported: nativeVoiceSupported || isMediaRecorderSupported(),
        lastError: state.dictaphoneError,
        captured: state.capturedRecording,
        existingThemes: state.existingThemes,
      });
    case 'proposals':
      return renderProposalsView({
        bundles: state.proposals,
        busyId: state.busyProposalId,
        editingId: state.editingProposalId,
      });
    case 'explorer':
      return renderExplorerView({
        currentDir: state.currentDir,
        entries: state.entries,
        searchText: state.searchText,
        searchHits: state.searchHits,
        openNote: state.openNote,
        openAudio: state.openAudio,
        linkedAudio: state.linkedAudio,
        editorTab: state.editorTab,
        fileHistory: state.fileHistory,
        selectedDiff: state.selectedDiff,
        creatingKind: state.creatingKind,
        movingEntry: state.movingEntry,
        conflicts: state.conflicts,
        activeConflict: state.activeConflict,
        aiMergedDraft: state.aiMergedDraft,
        mergingConflict: state.mergingConflict,
        isDesktop: isDesktopPlatform(),
      });
    case 'assistant':
      return renderAssistantView({
        question: state.assistantQuestion,
        asking: state.assistantAsking,
        autoSpeak: state.assistantAutoSpeak,
        aiOffline,
        replies: state.assistantReplies,
        semanticQuery: state.semanticQuery,
        semanticHits: state.semanticHits,
        semanticReport: state.semanticReport,
        reindexing: state.reindexing,
        savedWorkflows: state.savedWorkflows,
        templates: state.workflowTemplates,
        runningWorkflowId: state.runningWorkflowId,
        lastRunReport: state.lastRunReport,
        creatingWorkflow: state.creatingWorkflow,
      });
    case 'settings':
      return renderSettingsView({
        config: state.config,
        configError: state.configError,
        llmUsage: state.llmUsage,
        probeReport: state.probeReport,
        singleProbes: state.singleProbes,
        probingSourceId: state.probingSourceId,
        probing: state.probing,
        saving: state.savingSettings,
        syncing: state.syncing,
        lastSyncReport: state.lastSyncReport,
        isDesktop: isDesktopPlatform(),
      });
  }
}

function bindActiveViewEvents(mainEl: HTMLElement): void {
  const aiOffline = state.status?.llm_status === 'offline_or_exhausted';
  switch (state.activeView) {
    case 'dictaphone':
      bindDictaphoneEvents(mainEl, {
        onToggleRecord: () => void handleToggleRecord(),
        onFeedUtterance: (text) => void handleFeedUtterance(text),
        onFinishToWizard: () =>
          void openPostRecordingWizard({
            audioFilePath: null,
            audioPreviewUrl: null,
            mimeType: null,
            durationMs: 0,
            sizeBytes: 0,
          }),
        onProcessInbox: () => void handleProcessInbox(),
        onChooseRawStore: () => {
          if (!state.capturedRecording) return;
          state.capturedRecording.mode = 'raw';
          state.capturedRecording.error = null;
          render();
        },
        onCleanWithAi: () => void handleCleanCapturedWithAi(),
        onAutoOrganizeAgent: () => {
          const audioPath = state.capturedRecording?.audioFilePath ?? null;
          void handleFinishAndOrganize(audioPath);
        },
        onDiscardCaptured: () => void handleDiscardCaptured(),
        onOpenSettings: () => navigateToView('settings'),
        onUpdateCapturedDraft: (patch) => {
          if (!state.capturedRecording) return;
          Object.assign(state.capturedRecording, patch);
          render();
        },
        onStoreCaptured: (payload) => void handleStoreCaptured(payload),
      });
      break;

    case 'proposals':
      bindProposalsEvents(
        mainEl,
        {
          bundles: state.proposals,
          busyId: state.busyProposalId,
          editingId: state.editingProposalId,
        },
        {
          onRefresh: () => void loadProposals(),
          onToggleEdit: (id) => {
            state.editingProposalId = id;
            render();
          },
          onSaveEdits: (edited: ClassificationProposal) => {
            void previewEditedProposal(edited)
              .then((preview) => {
                state.proposals = state.proposals.map((b) =>
                  b.proposal.proposal_id === edited.proposal_id ? { proposal: edited, preview } : b,
                );
                state.editingProposalId = null;
                render();
                showToast('Aperçu mis à jour', 'success');
              })
              .catch((err) => showToast(`Proposition invalide : ${String(err)}`, 'error'));
          },
          onApprove: (proposal) => {
            state.busyProposalId = proposal.proposal_id;
            render();
            void approveProposal(proposal)
              .then(async (report) => {
                await loadProposals();
                await loadExplorerDir(state.currentDir);
                showToast(
                  `Classé et committé (${report.applied_paths.length} opération(s))`,
                  'success',
                );
              })
              .catch((err) => showToast(`Échec validation : ${String(err)}`, 'error'))
              .finally(() => {
                state.busyProposalId = null;
                render();
              });
          },
          onReject: (id, keepInInbox) => {
            state.busyProposalId = id;
            render();
            void rejectProposal(id, keepInInbox)
              .then(async (inboxPath) => {
                await loadProposals();
                showToast(inboxPath ? `Conservé dans ${inboxPath}` : 'Proposition rejetée');
              })
              .catch((err) => showToast(`Erreur : ${String(err)}`, 'error'))
              .finally(() => {
                state.busyProposalId = null;
                render();
              });
          },
        },
      );
      break;

    case 'explorer':
      bindExplorerEvents(
        mainEl,
        {
          currentDir: state.currentDir,
          entries: state.entries,
          searchText: state.searchText,
          searchHits: state.searchHits,
          openNote: state.openNote,
          openAudio: state.openAudio,
          linkedAudio: state.linkedAudio,
          editorTab: state.editorTab,
          fileHistory: state.fileHistory,
          selectedDiff: state.selectedDiff,
          creatingKind: state.creatingKind,
          movingEntry: state.movingEntry,
          conflicts: state.conflicts,
          activeConflict: state.activeConflict,
          aiMergedDraft: state.aiMergedDraft,
          mergingConflict: state.mergingConflict,
          isDesktop: isDesktopPlatform(),
        },
        {
          onNavigateDir: (relDir) => void loadExplorerDir(relDir),
          onSearch: (text) => {
            state.searchText = text;
            if (!text) {
              state.searchHits = null;
              render();
              return;
            }
            void vaultSearch({ text, theme: null, tag: null, limit: 30 })
              .then((hits) => {
                state.searchHits = hits;
                render();
              })
              .catch((err) => showToast(`Erreur recherche : ${String(err)}`, 'error'));
          },
          onOpenNote: (relPath) => void openNoteByPath(relPath),
          onOpenAudio: (relPath) => void openAudioByPath(relPath),
          onCloseNote: () => {
            state.openNote = null;
            state.selectedDiff = null;
            clearLinkedAudio();
            void loadExplorerDir(state.currentDir);
          },
          onCloseAudio: () => {
            clearOpenAudio();
            void loadExplorerDir(state.currentDir);
          },
          onTranscribeAudio: (relPath) => void handleTranscribeVaultAudio(relPath),
          onSwitchEditorTab: (tab) => {
            state.editorTab = tab;
            render();
          },
          onSaveNote: (title, theme, tags, body) => {
            if (!state.openNote) return;
            const relPath = state.openNote.relative_path;
            const now = new Date().toISOString();
            const fm = state.openNote.frontmatter
              ? { ...state.openNote.frontmatter, title, theme, tags, updated_at: now }
              : {
                  id: crypto.randomUUID(),
                  title,
                  theme,
                  tags,
                  created_at: now,
                  updated_at: now,
                  source: 'manual' as const,
                };
            void vaultUpdateNote(relPath, fm, body)
              .then(async () => {
                state.openNote = await vaultReadNote(relPath);
                state.fileHistory = await vaultFileHistory(relPath, 20);
                render();
                showToast('Note enregistrée et committée', 'success');
              })
              .catch((err) => showToast(`Erreur sauvegarde : ${String(err)}`, 'error'));
          },
          onInspectCommit: (oid) => {
            void vaultCommitDiff(oid)
              .then((patch) => {
                state.selectedDiff = { oid, patch };
                render();
              })
              .catch((err) => showToast(`Erreur diff : ${String(err)}`, 'error'));
          },
          onRestoreCommit: (oid) => {
            if (!state.openNote) return;
            const relPath = state.openNote.relative_path;
            void confirmAction({
              title: 'Restaurer cette version ?',
              message: `La note « ${relPath} » reviendra à l'état du commit ${oid.slice(0, 7)} (un nouveau commit Git sera créé).`,
              confirmLabel: 'Restaurer',
            }).then((confirmed) => {
              if (!confirmed) return;
              void vaultRestoreNote(relPath, oid)
                .then(async () => {
                  state.openNote = await vaultReadNote(relPath);
                  state.fileHistory = await vaultFileHistory(relPath, 20);
                  state.editorTab = 'edit';
                  state.selectedDiff = null;
                  render();
                  showToast('Version restaurée et committée', 'success');
                })
                .catch((err) => showToast(`Erreur restauration : ${String(err)}`, 'error'));
            });
          },
          onStartCreate: (kind) => {
            state.creatingKind = kind;
            state.movingEntry = null;
            render();
          },
          onConfirmCreateDir: (name) => {
            const rel = state.currentDir ? `${state.currentDir}/${name}` : name;
            void vaultCreateDir(rel)
              .then(async () => {
                await refreshThemes();
                await loadExplorerDir(state.currentDir);
                showToast(`Dossier « ${name} » créé`, 'success');
              })
              .catch((err) => showToast(`Erreur création dossier : ${String(err)}`, 'error'));
          },
          onConfirmCreateNote: (filename, title) => {
            const rel = state.currentDir ? `${state.currentDir}/${filename}` : filename;
            const theme = state.currentDir?.split('/')[0] ?? null;
            void vaultCreateNote(rel, title, theme, [], `# ${title}\n\n`)
              .then(async () => {
                await loadExplorerDir(state.currentDir);
                await openNoteByPath(rel);
                showToast(`Note « ${title} » créée`, 'success');
              })
              .catch((err) => showToast(`Erreur création note : ${String(err)}`, 'error'));
          },
          onStartMove: (entry) => {
            state.movingEntry = entry;
            state.creatingKind = null;
            render();
          },
          onConfirmMove: (fromRel, toRel) => {
            void vaultRenameOrMove(fromRel, toRel)
              .then(async () => {
                await refreshThemes();
                await loadExplorerDir(state.currentDir);
                showToast(`Déplacé vers ${toRel}`, 'success');
              })
              .catch((err) => showToast(`Erreur déplacement : ${String(err)}`, 'error'));
          },
          onDeleteEntry: (entry) => {
            const isDir = entry.kind === 'directory';
            void confirmAction({
              title: isDir ? `Supprimer le dossier « ${entry.name} » ?` : `Supprimer « ${entry.name} » ?`,
              message: isDir
                ? 'Le dossier et tout son contenu seront supprimés du dépôt (l’historique Git reste conservé).'
                : `Le fichier « ${entry.relative_path} » sera supprimé du dépôt (récupérable dans l’historique Git).`,
              confirmLabel: 'Supprimer',
              danger: true,
            }).then((confirmed) => {
              if (!confirmed) return;
              void vaultDeleteEntry(entry.relative_path)
                .then(async () => {
                  if (state.openAudio?.relativePath === entry.relative_path) {
                    clearOpenAudio();
                  }
                  if (state.openNote?.relative_path === entry.relative_path) {
                    state.openNote = null;
                    clearLinkedAudio();
                  }
                  await refreshThemes();
                  await loadExplorerDir(state.currentDir);
                  showToast(`Supprimé : ${entry.name}`);
                })
                .catch((err) => showToast(`Erreur suppression : ${String(err)}`, 'error'));
            });
          },
          onOpenVaultFolder: () => void handleOpenVaultFolder(),
          onSelectConflict: (conflict) => {
            state.activeConflict = conflict;
            state.aiMergedDraft = null;
            render();
          },
          onAiMergeConflict: (conflictPath) => {
            state.mergingConflict = true;
            render();
            void syncAiMergeConflict(conflictPath)
              .then((merged) => {
                state.aiMergedDraft = merged;
                showToast('Fusion IA prête à vérifier', 'success');
              })
              .catch((err) => showToast(`Erreur fusion IA : ${String(err)}`, 'error'))
              .finally(() => {
                state.mergingConflict = false;
                render();
              });
          },
          onResolveConflict: (conflictPath, resolution) => {
            void syncResolveConflict(conflictPath, resolution)
              .then(async () => {
                state.activeConflict = null;
                state.aiMergedDraft = null;
                await loadExplorerDir(state.currentDir);
                showToast('Conflit résolu et committé', 'success');
              })
              .catch((err) => showToast(`Erreur résolution : ${String(err)}`, 'error'));
          },
        },
      );
      break;

    case 'assistant':
      bindAssistantEvents(
        mainEl,
        {
          question: state.assistantQuestion,
          asking: state.assistantAsking,
          autoSpeak: state.assistantAutoSpeak,
          aiOffline,
          replies: state.assistantReplies,
          semanticQuery: state.semanticQuery,
          semanticHits: state.semanticHits,
          semanticReport: state.semanticReport,
          reindexing: state.reindexing,
          savedWorkflows: state.savedWorkflows,
          templates: state.workflowTemplates,
          runningWorkflowId: state.runningWorkflowId,
          lastRunReport: state.lastRunReport,
          creatingWorkflow: state.creatingWorkflow,
        },
        {
          onAsk: (question) => {
            state.assistantQuestion = '';
            state.assistantAsking = true;
            render();
            void assistantAsk(question)
              .then((reply) => {
                state.assistantReplies.push({ question, reply });
                if (state.assistantAutoSpeak) {
                  void speakText(reply.spoken_summary, state.config?.voice.language ?? 'fr');
                }
              })
              .catch((err) => showToast(`Erreur assistant : ${String(err)}`, 'error'))
              .finally(() => {
                state.assistantAsking = false;
                render();
              });
          },
          onToggleAutoSpeak: (enabled) => {
            state.assistantAutoSpeak = enabled;
          },
          onSpeakText: (txt) => void speakText(txt, state.config?.voice.language ?? 'fr'),
          onOpenNote: (relPath) => void openNoteByPath(relPath),
          onOpenSettings: () => navigateToView('settings'),
          onSemanticReindex: () => {
            state.reindexing = true;
            render();
            void semanticReindex()
              .then((report) => {
                state.semanticReport = report;
                showToast(`Index sémantique à jour (${report.total_indexed} note(s))`, 'success');
              })
              .catch((err) => showToast(`Erreur embeddings : ${String(err)}`, 'error'))
              .finally(() => {
                state.reindexing = false;
                render();
              });
          },
          onSemanticSearch: (query) => {
            state.semanticQuery = query;
            void semanticSearch(query, 8)
              .then((hits) => {
                state.semanticHits = hits;
                render();
              })
              .catch((err) => showToast(`Erreur recherche sémantique : ${String(err)}`, 'error'));
          },
          onInstallTemplate: (tpl) => {
            void workflowSave(tpl)
              .then(async () => {
                await loadWorkflows();
                showToast(`Workflow « ${tpl.name} » installé`, 'success');
              })
              .catch((err) => showToast(`Erreur installation : ${String(err)}`, 'error'));
          },
          onToggleWorkflow: (wf) => {
            void workflowSave(wf)
              .then(async () => {
                await loadWorkflows();
                showToast(`Workflow ${wf.enabled ? 'activé' : 'mis en pause'}`);
              })
              .catch((err) => showToast(`Erreur : ${String(err)}`, 'error'));
          },
          onDeleteWorkflow: (id) => {
            const wf = state.savedWorkflows.find((w) => w.id === id);
            void confirmAction({
              title: `Supprimer le workflow « ${wf?.name ?? id} » ?`,
              message: 'Le fichier de workflow sera retiré de .voice2notes/workflows/.',
              confirmLabel: 'Supprimer',
              danger: true,
            }).then((confirmed) => {
              if (!confirmed) return;
              void workflowDelete(id)
                .then(async () => {
                  await loadWorkflows();
                  showToast('Workflow supprimé');
                })
                .catch((err) => showToast(`Erreur suppression : ${String(err)}`, 'error'));
            });
          },
          onRunWorkflow: (id) => {
            state.runningWorkflowId = id;
            render();
            void workflowRun(id, '')
              .then((report) => {
                state.lastRunReport = report;
                if (state.assistantAutoSpeak && report.spoken_responses.length > 0) {
                  void speakText(
                    report.spoken_responses.join('. '),
                    state.config?.voice.language ?? 'fr',
                  );
                }
                showToast(
                  report.succeeded ? 'Workflow exécuté' : 'Workflow en échec',
                  report.succeeded ? 'success' : 'error',
                );
              })
              .catch((err) => showToast(`Erreur workflow : ${String(err)}`, 'error'))
              .finally(() => {
                state.runningWorkflowId = null;
                render();
              });
          },
          onToggleCreateWorkflow: (open) => {
            state.creatingWorkflow = open;
            render();
          },
          onCreateSimpleWorkflow: ({ name, triggerPhrase, webhookUrl, prompt }) => {
            const id =
              name
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-|-$/g, '') || `wf-${Date.now()}`;
            const steps: WorkflowDefinition['steps'] = [
              {
                id: 'tasks',
                depends_on: [],
                action: { kind: 'list_pending_tasks', theme_filter: null },
              },
              {
                id: 'llm',
                depends_on: ['tasks'],
                action: {
                  kind: 'llm_prompt',
                  model: state.config?.agent.model ?? 'auto:smart',
                  prompt_template: prompt,
                },
              },
              {
                id: 'speak',
                depends_on: ['llm'],
                action: { kind: 'speak_tts', text_template: '{{llm.output}}' },
              },
            ];
            if (webhookUrl) {
              steps.push({
                id: 'webhook',
                depends_on: ['llm'],
                action: {
                  kind: 'http_webhook',
                  url: webhookUrl,
                  method: 'POST',
                  body_template: '{"output":"{{llm.output}}"}',
                },
              });
            }
            const wf: WorkflowDefinition = {
              id,
              name,
              enabled: true,
              trigger: triggerPhrase
                ? { type: 'voice_command', phrase_pattern: triggerPhrase }
                : { type: 'manual' },
              steps,
            };
            void workflowSave(wf)
              .then(async () => {
                state.creatingWorkflow = false;
                await loadWorkflows();
                showToast(`Workflow « ${name} » créé`, 'success');
              })
              .catch((err) => showToast(`Erreur création workflow : ${String(err)}`, 'error'));
          },
        },
      );
      break;

    case 'settings':
      bindSettingsEvents(
        mainEl,
        {
          config: state.config,
          configError: state.configError,
          llmUsage: state.llmUsage,
          probeReport: state.probeReport,
          singleProbes: state.singleProbes,
          probingSourceId: state.probingSourceId,
          probing: state.probing,
          saving: state.savingSettings,
          syncing: state.syncing,
          lastSyncReport: state.lastSyncReport,
          isDesktop: isDesktopPlatform(),
        },
        {
          onReloadConfig: () => void loadSettingsData(),
          onDraftChange: (draft) => {
            state.config = draft;
          },
          onAddExternalSource: (preset, draft) => {
            const list = [...(draft.llm.external_sources ?? [])];
            const created: ExternalLlmSource = {
              id: `ext-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: preset.name,
              base_url: preset.base_url,
              api_key: '',
              model_override: preset.model_override || null,
              enabled: true,
              timeout_ms: 8000,
            };
            list.push(created);
            draft.llm.external_sources = list;
            state.config = draft;
            render();
            showToast(`Source « ${preset.name} » ajoutée — renseigne sa clé API puis enregistre`);
          },
          onRemoveExternalSource: (id, draft) => {
            const target = (draft.llm.external_sources ?? []).find((s) => s.id === id);
            void confirmAction({
              title: `Supprimer la source « ${target?.name ?? 'externe'} » ?`,
              message: 'Cette source sera retirée de la chaîne de secours FreeLLMAPI.',
              confirmLabel: 'Supprimer',
              danger: true,
            }).then((confirmed) => {
              if (!confirmed) return;
              draft.llm.external_sources = (draft.llm.external_sources ?? []).filter(
                (s) => s.id !== id,
              );
              delete state.singleProbes[id];
              state.config = draft;
              render();
              showToast('Source externe supprimée (pense à enregistrer)');
            });
          },
          onMoveExternalSource: (id, delta, draft) => {
            const list = [...(draft.llm.external_sources ?? [])];
            const idx = list.findIndex((s) => s.id === id);
            const nextIdx = idx + delta;
            if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return;
            const [item] = list.splice(idx, 1);
            list.splice(nextIdx, 0, item);
            draft.llm.external_sources = list;
            state.config = draft;
            render();
          },
          onProbeSingleSource: (source, draft) => {
            state.config = draft;
            state.probingSourceId = source.id;
            render();
            void probeSingleLlmSource(source)
              .then((diag) => {
                state.singleProbes[source.id] = diag;
                showToast(
                  diag.competent_ready
                    ? `✓ ${source.name} : connecté (${diag.competent_ready_models.length} modèle(s) prêt(s))`
                    : `✗ ${source.name} : ${diag.error ?? 'aucun modèle prêt'}`,
                  diag.competent_ready ? 'success' : 'error',
                );
              })
              .catch((err) => showToast(`Erreur test ${source.name} : ${String(err)}`, 'error'))
              .finally(() => {
                state.probingSourceId = null;
                render();
              });
          },
          onRefreshUsage: () =>
            void refreshLlmUsage().then(() => {
              render();
              showToast('Consommation LLM actualisée');
            }),
          onResetUsage: () => {
            void confirmAction({
              title: 'Réinitialiser les compteurs LLM ?',
              message: 'L’historique cumulé de requêtes et tokens par modèle sera remis à zéro.',
              confirmLabel: 'Réinitialiser',
              danger: true,
            }).then((confirmed) => {
              if (!confirmed) return;
              void resetLlmUsage()
                .then((empty) => {
                  state.llmUsage = empty;
                  render();
                  showToast('Compteurs de consommation réinitialisés');
                })
                .catch((err) => showToast(`Erreur réinitialisation : ${String(err)}`, 'error'));
            });
          },
          onProbe: (draft) => {
            state.config = draft;
            state.probing = true;
            render();
            void saveConfig(draft)
              .then(async (saved) => {
                state.config = saved;
                const report = await probeLlmInstances();
                state.probeReport = report;
                for (const ext of report.externals) {
                  state.singleProbes[ext.id] = ext.diagnostic;
                }
                await refreshStatus();
                await refreshLlmUsage();
                const okCount =
                  (report.primary.competent_ready ? 1 : 0) +
                  (report.backup?.competent_ready ? 1 : 0) +
                  report.externals.filter((e) => e.diagnostic.competent_ready).length;
                showToast(
                  okCount > 0
                    ? `✓ ${okCount} source(s) LLM prête(s) — voir le détail ci-dessous`
                    : '✗ Aucune source LLM joignable — voir les diagnostics ci-dessous',
                  okCount > 0 ? 'success' : 'warning',
                );
              })
              .catch((err) => showToast(`Erreur test LLM : ${String(err)}`, 'error'))
              .finally(() => {
                state.probing = false;
                render();
              });
          },
          onSyncNow: () => void handleSyncNow(),
          onPickVaultFolder: () => void handlePickVaultFolder(),
          onOpenVaultFolder: () => void handleOpenVaultFolder(),
          onSave: (updated) => {
            state.savingSettings = true;
            render();
            void saveConfig(updated)
              .then(async (saved) => {
                state.config = saved;
                state.configError = null;
                await refreshThemes();
                await refreshStatus();
                showToast('Paramètres enregistrés', 'success');
              })
              .catch((err) => showToast(`Erreur sauvegarde : ${String(err)}`, 'error'))
              .finally(() => {
                state.savingSettings = false;
                render();
              });
          },
          onOpenShortcutSettings: (target) => {
            void openAndroidShortcutSettings(target)
              .then((opened) => {
                if (!opened) {
                  showToast('Réglages raccourcis disponibles uniquement sur Android');
                }
              })
              .catch((err) => showToast(`Impossible d'ouvrir les réglages : ${String(err)}`, 'error'));
          },
        },
      );
      break;
  }
}

function renderNavButtons(): string {
  return `
    <button type="button" class="v2n-sidebar-nav__item" data-view="dictaphone">
      <ds-icon type="play"></ds-icon><span>Dictaphone</span>
    </button>
    <button type="button" class="v2n-sidebar-nav__item" data-view="proposals">
      <ds-icon type="ok-circle"></ds-icon><span data-nav-label="proposals">Propositions IA</span>
    </button>
    <button type="button" class="v2n-sidebar-nav__item" data-view="explorer">
      <ds-icon type="folder"></ds-icon><span data-nav-label="explorer">Explorateur</span>
    </button>
    <button type="button" class="v2n-sidebar-nav__item" data-view="assistant">
      <ds-icon type="chat"></ds-icon><span>Assistant &amp; Automations</span>
    </button>
    <button type="button" class="v2n-sidebar-nav__item" data-view="settings">
      <ds-icon type="cog"></ds-icon><span>Paramètres</span>
    </button>
  `;
}

function mountShell(): void {
  const root = document.querySelector<HTMLDivElement>('#app');
  if (!root || shellMounted) return;

  root.innerHTML = `
    <div id="v2n-shell" class="v2n-shell ${railCollapsed ? 'v2n-shell--rail-collapsed' : ''}">
      <header class="v2n-topbar">
        <ds-title-bar>
          <div slot="before" class="v2n-topbar__left">
            <button id="v2n-menu-btn" type="button" class="v2n-icon-btn v2n-mobile-only" aria-label="Ouvrir le menu">
              <ds-icon type="menu"></ds-icon>
            </button>
            <button
              id="v2n-rail-toggle"
              type="button"
              class="v2n-icon-btn v2n-desktop-only"
              aria-label="Afficher ou masquer le menu latéral"
              aria-expanded="${!railCollapsed}"
              title="Afficher / masquer le menu de gauche"
            >
              <ds-icon type="menu"></ds-icon>
            </button>
          </div>
          <strong class="v2n-brand">voice2Notes</strong>
          <div slot="after" class="v2n-topbar__actions">
            <button id="v2n-theme-toggle" type="button" class="v2n-icon-btn" title="Basculer thème sombre / clair">
              <ds-icon type="${activeTheme === 'dark' ? 'star' : 'eye'}"></ds-icon>
              <span id="v2n-theme-label" class="v2n-desktop-only">${activeTheme === 'dark' ? 'Clair' : 'Sombre'}</span>
            </button>
            <button id="v2n-quick-sync" type="button" class="v2n-icon-btn" aria-label="Synchroniser le dépôt Git">
              <ds-icon type="arrows-cw"></ds-icon>
              <span id="v2n-quick-sync-label" class="v2n-desktop-only">Sync</span>
            </button>
            <div id="v2n-topbar-badges" class="v2n-topbar__badges"></div>
            <button id="v2n-llm-status-btn" type="button" class="v2n-status-btn" title="Voir la configuration FreeLLMAPI">
              <ds-badge id="v2n-llm-badge" type="neutral">IA : Vérification…</ds-badge>
            </button>
          </div>
        </ds-title-bar>
      </header>

      <ds-sidebar id="v2n-sidebar" h-pos="left" label="Navigation voice2Notes">
        <nav class="v2n-sidebar-nav" aria-label="Vues principales">
          ${renderNavButtons()}
        </nav>
      </ds-sidebar>

      <div class="v2n-workspace">
        <aside class="v2n-desktop-rail" aria-label="Navigation Desktop">
          ${renderNavButtons()}
        </aside>

        <main id="v2n-main" class="v2n-main"></main>
      </div>

      <nav class="v2n-bottom-tabs" aria-label="Navigation rapide">
        <button type="button" class="v2n-bottom-tabs__btn" data-view="dictaphone">
          <ds-icon type="play"></ds-icon><span>Dicter</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="proposals">
          <ds-icon type="ok-circle"></ds-icon><span data-bottom-label="proposals">Valider</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="explorer">
          <ds-icon type="folder"></ds-icon><span>Notes</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="assistant">
          <ds-icon type="chat"></ds-icon><span>Assistant</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="settings">
          <ds-icon type="cog"></ds-icon><span>Réglages</span>
        </button>
      </nav>

      <ds-toaster id="v2n-toaster" position="bottom,right" closing-delay="4200"></ds-toaster>

      <div id="v2n-confirm-overlay" class="v2n-confirm-overlay" role="dialog" aria-modal="true" aria-labelledby="v2n-confirm-title" hidden>
        <div class="v2n-confirm-dialog">
          <h2 id="v2n-confirm-title" class="v2n-h2">Confirmation</h2>
          <p id="v2n-confirm-message" class="v2n-muted"></p>
          <div class="v2n-actions-row v2n-confirm-actions">
            <button id="v2n-confirm-cancel" type="button" class="v2n-icon-btn">Annuler</button>
            <button id="v2n-confirm-ok" type="button" class="v2n-icon-btn v2n-icon-btn--danger">Confirmer</button>
          </div>
        </div>
      </div>
    </div>
  `;

  shellMounted = true;

  const sidebar = document.querySelector<HTMLDsSidebarElement>('#v2n-sidebar');
  document.querySelector<HTMLButtonElement>('#v2n-menu-btn')?.addEventListener('click', () => {
    void sidebar?.toggle();
  });

  document.querySelector<HTMLButtonElement>('#v2n-rail-toggle')?.addEventListener('click', () => {
    railCollapsed = !railCollapsed;
    try {
      localStorage.setItem('v2n-rail-collapsed', railCollapsed ? '1' : '0');
    } catch {
      // Ignore
    }
    const shell = document.querySelector<HTMLElement>('#v2n-shell');
    shell?.classList.toggle('v2n-shell--rail-collapsed', railCollapsed);
    document
      .querySelector<HTMLButtonElement>('#v2n-rail-toggle')
      ?.setAttribute('aria-expanded', String(!railCollapsed));
  });

  document.querySelector<HTMLButtonElement>('#v2n-theme-toggle')?.addEventListener('click', () => {
    activeTheme = activeTheme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', activeTheme);
    try {
      localStorage.setItem('v2n-theme', activeTheme);
    } catch {
      // Ignore
    }
    const lbl = document.querySelector<HTMLElement>('#v2n-theme-label');
    if (lbl) lbl.textContent = activeTheme === 'dark' ? 'Clair' : 'Sombre';
  });

  document.querySelector<HTMLButtonElement>('#v2n-quick-sync')?.addEventListener('click', () => {
    void handleSyncNow();
  });

  document.querySelector<HTMLButtonElement>('#v2n-llm-status-btn')?.addEventListener('click', () => {
    navigateToView('settings');
  });

  document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.view as ViewId | undefined;
      if (target) navigateToView(target);
    });
  });

  document.querySelector<HTMLButtonElement>('#v2n-confirm-cancel')?.addEventListener('click', () => {
    closeConfirmDialog(false);
  });
  document.querySelector<HTMLButtonElement>('#v2n-confirm-ok')?.addEventListener('click', () => {
    closeConfirmDialog(true);
  });
  document.querySelector<HTMLDivElement>('#v2n-confirm-overlay')?.addEventListener('click', (ev) => {
    if (ev.target === ev.currentTarget) closeConfirmDialog(false);
  });
}

function updateShellChrome(): void {
  const pendingCount = state.proposals.length;
  const conflictCount = state.conflicts.length;
  const badge = badgeForAvailability(state.status?.llm_status ?? null);

  const syncBtn = document.querySelector<HTMLButtonElement>('#v2n-quick-sync');
  if (syncBtn) syncBtn.disabled = state.syncing;
  const syncLbl = document.querySelector<HTMLElement>('#v2n-quick-sync-label');
  if (syncLbl) syncLbl.textContent = state.syncing ? 'Sync…' : 'Sync';

  const llmBadge = document.querySelector<HTMLElement>('#v2n-llm-badge');
  if (llmBadge) {
    llmBadge.setAttribute('type', badge.type);
    llmBadge.textContent = badge.text;
  }

  const extraBadges = document.querySelector<HTMLElement>('#v2n-topbar-badges');
  if (extraBadges) {
    extraBadges.innerHTML = `
      ${
        conflictCount > 0
          ? `<ds-badge type="warning" count="${conflictCount}" label="${escapeHtml(`${conflictCount} conflit(s)`)}"></ds-badge>`
          : ''
      }
      ${
        pendingCount > 0
          ? `<ds-badge type="info" count="${pendingCount}" label="${escapeHtml(`${pendingCount} proposition(s) à valider`)}"></ds-badge>`
          : ''
      }
    `;
  }

  document.querySelectorAll<HTMLElement>('[data-nav-label="proposals"]').forEach((el) => {
    el.textContent = pendingCount > 0 ? `Propositions IA (${pendingCount})` : 'Propositions IA';
  });
  document.querySelectorAll<HTMLElement>('[data-nav-label="explorer"]').forEach((el) => {
    el.textContent = conflictCount > 0 ? `Explorateur (${conflictCount}!)` : 'Explorateur';
  });
  document.querySelectorAll<HTMLElement>('[data-bottom-label="proposals"]').forEach((el) => {
    el.textContent = pendingCount > 0 ? `Valider (${pendingCount})` : 'Valider';
  });

  document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((btn) => {
    if (btn.dataset.view === state.activeView) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });
}

function render(): void {
  if (!shellMounted) {
    mountShell();
  }
  updateShellChrome();

  const mainEl = document.querySelector<HTMLElement>('#v2n-main');
  if (!mainEl) return;

  const sameView = lastRenderedView === state.activeView;
  const scrollY = sameView ? window.scrollY : 0;
  lastRenderedView = state.activeView;

  mainEl.innerHTML = renderActiveViewMarkup();
  bindActiveViewEvents(mainEl);

  if (sameView) {
    window.scrollTo(0, scrollY);
  } else {
    window.scrollTo(0, 0);
  }
}

// Raccourcis clavier Desktop : Ctrl+S (sauver note), Ctrl+K (recherche), Échap (fermer modale)
window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && activeConfirmResolve) {
    ev.preventDefault();
    closeConfirmDialog(false);
    return;
  }
  if (!(ev.ctrlKey || ev.metaKey)) return;
  const key = ev.key.toLowerCase();
  if (key === 's' && state.activeView === 'explorer' && state.openNote) {
    ev.preventDefault();
    const form = document.querySelector<HTMLFormElement>('#v2n-note-editor-form');
    form?.requestSubmit();
  } else if (key === 'k') {
    ev.preventDefault();
    state.activeView = 'explorer';
    state.openNote = null;
    clearOpenAudio();
    clearLinkedAudio();
    render();
    document.querySelector<HTMLInputElement>('#v2n-search-input')?.focus();
  }
});

async function bootstrap(): Promise<void> {
  // Premier rendu synchrone immédiat pour éviter tout écran blanc au démarrage.
  render();

  const results = await Promise.allSettled([
    getConfig(),
    listPendingProposals(),
    vaultListDir(null),
    syncListConflicts(),
    workflowList(),
    getNativeRecorderStatus(),
    getLlmUsage(),
  ]);

  if (results[0].status === 'fulfilled') {
    state.config = results[0].value;
    state.configError = null;
  } else {
    state.configError = String(results[0].reason);
  }
  if (results[1].status === 'fulfilled') state.proposals = results[1].value;
  if (results[2].status === 'fulfilled') {
    state.entries = results[2].value;
    state.existingThemes = extractThemeNames(results[2].value);
  }
  if (results[3].status === 'fulfilled') state.conflicts = results[3].value;
  if (results[4].status === 'fulfilled') {
    state.savedWorkflows = results[4].value.saved;
    state.workflowTemplates = results[4].value.templates;
  }
  if (results[5].status === 'fulfilled') {
    nativeVoiceSupported = results[5].value.platformSupported;
    if (results[5].value.listening) {
      state.isRecording = true;
      startRecordingTimer();
    }
  }
  if (results[6].status === 'fulfilled') {
    state.llmUsage = results[6].value;
  }

  render();

  // Sonde FreeLLMAPI asynchrone non bloquante : met à jour uniquement le chrome sans écraser la vue active.
  void refreshStatus();

  if (isTauriRuntime()) {
    try {
      await listen<string>('voice2notes://utterance', (event) => {
        if (event.payload) void handleFeedUtterance(event.payload);
      });
      await listen('voice2notes://toggle-dictation', () => {
        state.activeView = 'dictaphone';
        void handleToggleRecord();
      });
    } catch (err) {
      console.warn('Impossible d’enregistrer les écouteurs Tauri globaux :', err);
    }

    if (nativeVoiceSupported) {
      await subscribeNativeVoiceEvents({
        onUtterance: (ev) => {
          if (ev.isFinal && ev.text) {
            void handleFeedUtterance(ev.text);
          }
        },
        onStateChanged: (ev) => {
          if (ev.listening && !state.isRecording) {
            state.isRecording = true;
            startRecordingTimer();
            void startDictationSession().then((s) => {
              state.session = s;
              render();
            });
          } else if (!ev.listening && state.isRecording && !stoppingRecording) {
            state.isRecording = false;
            stopRecordingTimer();
            const elapsedMs = Math.max(0, Date.now() - recordingStartedAtMs);
            void openPostRecordingWizard({
              audioFilePath: ev.audioFilePath ?? null,
              audioPreviewUrl: null,
              mimeType: ev.audioFilePath ? 'audio/mp4' : null,
              durationMs: elapsedMs,
              sizeBytes: 0,
            });
          }
        },
      });
    }
  }
}

void bootstrap().catch((err) => {
  showFatalError('Erreur d’initialisation voice2Notes', err);
});
