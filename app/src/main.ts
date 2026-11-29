import 'dot-stash/dist/css/default.css';
import './styles/main.scss';
import type {} from 'dot-stash';
import { defineCustomElements } from 'dot-stash/loader';
import { listen } from '@tauri-apps/api/event';
import {
  approveProposal,
  assistantAsk,
  feedDictationUtterance,
  finishAndOrganizeWithAudio,
  getAppStatus,
  getConfig,
  isTauriRuntime,
  listPendingProposals,
  previewEditedProposal,
  probeLlmInstances,
  processInboxDrafts,
  rejectProposal,
  saveConfig,
  semanticReindex,
  semanticSearch,
  startDictationSession,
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
  GitCommitSummary,
  LlmProbeReport,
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
import { bindAssistantEvents, renderAssistantView } from './views/assistant';
import { bindDictaphoneEvents, renderDictaphoneView } from './views/dictaphone';
import { bindExplorerEvents, renderExplorerView, type EditorTab } from './views/explorer';
import { bindProposalsEvents, renderProposalsView } from './views/proposals';
import { bindSettingsEvents, renderSettingsView } from './views/settings';

try {
  defineCustomElements();
} catch (err) {
  console.error('Erreur chargement composants dot-stash :', err);
}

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

interface BrowserSpeechRecognitionEvent {
  results: ArrayLike<{
    isFinal: boolean;
    0: { transcript: string };
  }>;
}

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

type SpeechCtor = new () => BrowserSpeechRecognition;

function getSpeechCtor(): SpeechCtor | null {
  const win = window as unknown as {
    SpeechRecognition?: SpeechCtor;
    webkitSpeechRecognition?: SpeechCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

interface GlobalState {
  activeView: ViewId;
  status: AppStatus | null;
  config: AppConfig | null;
  session: DictationSession | null;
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
  probing: boolean;
  savingSettings: boolean;
  syncing: boolean;
  lastSyncReport: MultiSyncReport | null;
}

const state: GlobalState = {
  activeView: 'dictaphone',
  status: null,
  config: null,
  session: null,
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
  probing: false,
  savingSettings: false,
  syncing: false,
  lastSyncReport: null,
};

let recognition: BrowserSpeechRecognition | null = null;
let nativeVoiceSupported = false;

function badgeForAvailability(avail: RouterAvailability): {
  type: 'success' | 'warning' | 'error';
  text: string;
} {
  switch (avail) {
    case 'primary_local_ready':
      return { type: 'success', text: 'IA : Local' };
    case 'backup_server_active':
      return { type: 'warning', text: 'IA : Backup' };
    case 'offline_or_exhausted':
      return { type: 'error', text: 'IA : Hors-ligne' };
  }
}

function showToast(message: string): void {
  const toaster = document.querySelector<HTMLDsToasterElement>('#v2n-toaster');
  if (!toaster) return;
  toaster.messages = [message];
  void toaster.displayToast();
}

function stopBrowserSpeech(): void {
  if (recognition) {
    recognition.onend = null;
    try {
      recognition.stop();
    } catch {
      // Déjà arrêté
    }
    recognition = null;
  }
}

function startBrowserSpeech(): void {
  const Ctor = getSpeechCtor();
  if (!Ctor) return;
  stopBrowserSpeech();
  const rec = new Ctor();
  rec.lang =
    state.config?.voice.language === 'fr' ? 'fr-FR' : (state.config?.voice.language ?? 'fr-FR');
  rec.continuous = true;
  rec.interimResults = false;
  rec.onresult = (event) => {
    const last = event.results[event.results.length - 1];
    if (last?.isFinal) {
      const text = last[0]?.transcript?.trim();
      if (text) void handleFeedUtterance(text);
    }
  };
  rec.onend = () => {
    if (state.session?.status === 'recording') {
      try {
        rec.start();
      } catch {
        // Ignore restart race
      }
    }
  };
  recognition = rec;
  try {
    rec.start();
  } catch {
    recognition = null;
  }
}

async function refreshStatus(): Promise<void> {
  try {
    state.status = await getAppStatus();
  } catch {
    // Garde le dernier statut connu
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
    showToast(`Erreur explorateur : ${String(err)}`);
    state.entries = [];
  }
  render();
}

async function openNoteByPath(relPath: string): Promise<void> {
  try {
    const [doc, history] = await Promise.all([
      vaultReadNote(relPath),
      vaultFileHistory(relPath, 20),
    ]);
    state.activeView = 'explorer';
    state.openNote = doc;
    state.fileHistory = history;
    state.editorTab = window.innerWidth >= 960 ? 'split' : 'edit';
    state.selectedDiff = null;
    state.activeConflict = null;
    render();
  } catch (err) {
    showToast(`Impossible d'ouvrir : ${String(err)}`);
  }
}

async function loadProposals(): Promise<void> {
  try {
    state.proposals = await listPendingProposals();
  } catch (err) {
    showToast(`Erreur propositions : ${String(err)}`);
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
    showToast(`Erreur workflows : ${String(err)}`);
  }
  render();
}

async function handleSyncNow(): Promise<void> {
  state.syncing = true;
  render();
  try {
    const report = await syncNow();
    state.lastSyncReport = report;
    state.conflicts = await syncListConflicts();
    await loadExplorerDir(state.currentDir);
    const conflictCount = state.conflicts.length;
    showToast(
      conflictCount > 0
        ? `Synchro terminée avec ${conflictCount} conflit(s) à résoudre`
        : 'Synchronisation Git & backups terminée',
    );
  } catch (err) {
    showToast(`Erreur synchro : ${String(err)}`);
  } finally {
    state.syncing = false;
    render();
  }
}

async function handleToggleRecord(): Promise<void> {
  if (state.session?.status === 'recording') {
    stopBrowserSpeech();
    let audioPath: string | null = null;
    if (nativeVoiceSupported) {
      const stopRes = await stopNativeListening();
      audioPath = stopRes.audioFilePath;
    }
    await handleFinishAndOrganize(audioPath);
    return;
  }
  state.dictaphoneError = null;
  state.session = await startDictationSession();
  if (nativeVoiceSupported) {
    try {
      await startNativeListening(
        state.config?.voice.language ?? 'fr',
        state.config?.voice.wake_word ?? 'Application',
        true,
      );
    } catch (err) {
      state.dictaphoneError = String(err);
    }
  } else {
    startBrowserSpeech();
  }
  render();
  showToast('Mode dictaphone démarré');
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
      stopBrowserSpeech();
      showToast('Dictée en pause');
    } else if (cmd.type === 'resume') {
      if (!nativeVoiceSupported) startBrowserSpeech();
      showToast('Dictée reprise');
    } else if (cmd.type === 'stop_and_process') {
      stopBrowserSpeech();
      let audioPath: string | null = null;
      if (nativeVoiceSupported) {
        const stopRes = await stopNativeListening();
        audioPath = stopRes.audioFilePath;
      }
      render();
      await handleFinishAndOrganize(audioPath);
      return;
    }
  }
  render();
}

async function handleFinishAndOrganize(audioFilePath: string | null = null): Promise<void> {
  if (!state.session || (state.session.segments.length === 0 && !audioFilePath)) {
    state.session = null;
    stopBrowserSpeech();
    render();
    showToast('Dictée arrêtée (aucun segment)');
    return;
  }

  state.analyzing = true;
  state.dictaphoneError = null;
  render();

  try {
    const res = await finishAndOrganizeWithAudio(audioFilePath, Boolean(audioFilePath));
    state.session = null;
    if (res.outcome.outcome === 'proposal_ready') {
      await loadProposals();
      state.activeView = 'proposals';
      render();
      showToast('Proposition de classement prête à valider');
    } else {
      await refreshStatus();
      render();
      showToast(`Hors-ligne : brouillon sauvegardé dans ${res.outcome.relative_path}`);
    }
  } catch (err) {
    state.dictaphoneError = String(err);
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
    if (bundles.length > 0) {
      state.activeView = 'proposals';
      showToast(`${bundles.length} proposition(s) générée(s) depuis _inbox/`);
    } else {
      showToast('Aucune proposition générée (vérifier FreeLLMAPI)');
    }
  } catch (err) {
    showToast(`Erreur _inbox : ${String(err)}`);
  } finally {
    state.analyzing = false;
    render();
  }
}

function renderActiveViewMarkup(): string {
  switch (state.activeView) {
    case 'dictaphone':
      return renderDictaphoneView({
        session: state.session,
        analyzing: state.analyzing,
        wakeWord: state.config?.voice.wake_word ?? 'Application',
        status: state.status,
        speechApiSupported: nativeVoiceSupported || getSpeechCtor() !== null,
        lastError: state.dictaphoneError,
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
        editorTab: state.editorTab,
        fileHistory: state.fileHistory,
        selectedDiff: state.selectedDiff,
        creatingKind: state.creatingKind,
        movingEntry: state.movingEntry,
        conflicts: state.conflicts,
        activeConflict: state.activeConflict,
        aiMergedDraft: state.aiMergedDraft,
        mergingConflict: state.mergingConflict,
      });
    case 'assistant':
      return renderAssistantView({
        question: state.assistantQuestion,
        asking: state.assistantAsking,
        autoSpeak: state.assistantAutoSpeak,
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
        probeReport: state.probeReport,
        probing: state.probing,
        saving: state.savingSettings,
        syncing: state.syncing,
        lastSyncReport: state.lastSyncReport,
      });
  }
}

function bindActiveViewEvents(mainEl: HTMLElement): void {
  switch (state.activeView) {
    case 'dictaphone':
      bindDictaphoneEvents(mainEl, {
        onToggleRecord: () => void handleToggleRecord(),
        onFeedUtterance: (text) => void handleFeedUtterance(text),
        onFinishAndOrganize: () => void handleFinishAndOrganize(),
        onProcessInbox: () => void handleProcessInbox(),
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
                showToast('Aperçu mis à jour');
              })
              .catch((err) => showToast(`Proposition invalide : ${String(err)}`));
          },
          onApprove: (proposal) => {
            state.busyProposalId = proposal.proposal_id;
            render();
            void approveProposal(proposal)
              .then(async (report) => {
                await loadProposals();
                await loadExplorerDir(state.currentDir);
                showToast(`Classé et committé (${report.applied_paths.length} opération(s))`);
              })
              .catch((err) => showToast(`Échec validation : ${String(err)}`))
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
              .catch((err) => showToast(`Erreur : ${String(err)}`))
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
          editorTab: state.editorTab,
          fileHistory: state.fileHistory,
          selectedDiff: state.selectedDiff,
          creatingKind: state.creatingKind,
          movingEntry: state.movingEntry,
          conflicts: state.conflicts,
          activeConflict: state.activeConflict,
          aiMergedDraft: state.aiMergedDraft,
          mergingConflict: state.mergingConflict,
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
              .catch((err) => showToast(`Erreur recherche : ${String(err)}`));
          },
          onOpenNote: (relPath) => void openNoteByPath(relPath),
          onCloseNote: () => {
            state.openNote = null;
            state.selectedDiff = null;
            void loadExplorerDir(state.currentDir);
          },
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
                showToast('Note enregistrée et committée');
              })
              .catch((err) => showToast(`Erreur sauvegarde : ${String(err)}`));
          },
          onInspectCommit: (oid) => {
            void vaultCommitDiff(oid)
              .then((patch) => {
                state.selectedDiff = { oid, patch };
                render();
              })
              .catch((err) => showToast(`Erreur diff : ${String(err)}`));
          },
          onRestoreCommit: (oid) => {
            if (!state.openNote) return;
            const relPath = state.openNote.relative_path;
            void vaultRestoreNote(relPath, oid)
              .then(async () => {
                state.openNote = await vaultReadNote(relPath);
                state.fileHistory = await vaultFileHistory(relPath, 20);
                state.editorTab = 'edit';
                state.selectedDiff = null;
                render();
                showToast('Version restaurée et committée');
              })
              .catch((err) => showToast(`Erreur restauration : ${String(err)}`));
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
                await loadExplorerDir(state.currentDir);
                showToast(`Dossier « ${name} » créé`);
              })
              .catch((err) => showToast(`Erreur création dossier : ${String(err)}`));
          },
          onConfirmCreateNote: (filename, title) => {
            const rel = state.currentDir ? `${state.currentDir}/${filename}` : filename;
            const theme = state.currentDir?.split('/')[0] ?? null;
            void vaultCreateNote(rel, title, theme, [], `# ${title}\n\n`)
              .then(async () => {
                await loadExplorerDir(state.currentDir);
                await openNoteByPath(rel);
                showToast(`Note « ${title} » créée`);
              })
              .catch((err) => showToast(`Erreur création note : ${String(err)}`));
          },
          onStartMove: (entry) => {
            state.movingEntry = entry;
            state.creatingKind = null;
            render();
          },
          onConfirmMove: (fromRel, toRel) => {
            void vaultRenameOrMove(fromRel, toRel)
              .then(async () => {
                await loadExplorerDir(state.currentDir);
                showToast(`Déplacé vers ${toRel}`);
              })
              .catch((err) => showToast(`Erreur déplacement : ${String(err)}`));
          },
          onDeleteEntry: (entry) => {
            void vaultDeleteEntry(entry.relative_path)
              .then(async () => {
                await loadExplorerDir(state.currentDir);
                showToast(`Supprimé : ${entry.name}`);
              })
              .catch((err) => showToast(`Erreur suppression : ${String(err)}`));
          },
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
                showToast('Fusion IA prête à vérifier');
              })
              .catch((err) => showToast(`Erreur fusion IA : ${String(err)}`))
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
                showToast('Conflit résolu et committé');
              })
              .catch((err) => showToast(`Erreur résolution : ${String(err)}`));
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
              .catch((err) => showToast(`Erreur assistant : ${String(err)}`))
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
          onSemanticReindex: () => {
            state.reindexing = true;
            render();
            void semanticReindex()
              .then((report) => {
                state.semanticReport = report;
                showToast(`Index sémantique à jour (${report.total_indexed} note(s))`);
              })
              .catch((err) => showToast(`Erreur embeddings : ${String(err)}`))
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
              .catch((err) => showToast(`Erreur recherche sémantique : ${String(err)}`));
          },
          onInstallTemplate: (tpl) => {
            void workflowSave(tpl)
              .then(async () => {
                await loadWorkflows();
                showToast(`Workflow « ${tpl.name} » installé`);
              })
              .catch((err) => showToast(`Erreur installation : ${String(err)}`));
          },
          onToggleWorkflow: (wf) => {
            void workflowSave(wf)
              .then(async () => {
                await loadWorkflows();
                showToast(`Workflow ${wf.enabled ? 'activé' : 'mis en pause'}`);
              })
              .catch((err) => showToast(`Erreur : ${String(err)}`));
          },
          onDeleteWorkflow: (id) => {
            void workflowDelete(id)
              .then(async () => {
                await loadWorkflows();
                showToast('Workflow supprimé');
              })
              .catch((err) => showToast(`Erreur suppression : ${String(err)}`));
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
                showToast(report.succeeded ? 'Workflow exécuté' : 'Workflow en échec');
              })
              .catch((err) => showToast(`Erreur workflow : ${String(err)}`))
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
                showToast(`Workflow « ${name} » créé`);
              })
              .catch((err) => showToast(`Erreur création workflow : ${String(err)}`));
          },
        },
      );
      break;

    case 'settings':
      bindSettingsEvents(
        mainEl,
        {
          config: state.config,
          probeReport: state.probeReport,
          probing: state.probing,
          saving: state.savingSettings,
          syncing: state.syncing,
          lastSyncReport: state.lastSyncReport,
        },
        {
          onProbe: () => {
            state.probing = true;
            render();
            void probeLlmInstances()
              .then(async (report) => {
                state.probeReport = report;
                await refreshStatus();
                showToast('Test FreeLLMAPI terminé');
              })
              .catch((err) => showToast(`Erreur test : ${String(err)}`))
              .finally(() => {
                state.probing = false;
                render();
              });
          },
          onSyncNow: () => void handleSyncNow(),
          onSave: (updated) => {
            state.savingSettings = true;
            render();
            void saveConfig(updated)
              .then(async (saved) => {
                state.config = saved;
                await refreshStatus();
                showToast('Paramètres enregistrés');
              })
              .catch((err) => showToast(`Erreur sauvegarde : ${String(err)}`))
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
              .catch((err) => showToast(`Impossible d'ouvrir les réglages : ${String(err)}`));
          },
        },
      );
      break;
  }
}

function renderNavButtons(pendingCount: number, conflictCount: number): string {
  return `
    <button type="button" class="v2n-sidebar-nav__item" data-view="dictaphone" ${state.activeView === 'dictaphone' ? 'aria-current="page"' : ''}>
      <ds-icon type="play"></ds-icon><span>Dictaphone</span>
    </button>
    <button type="button" class="v2n-sidebar-nav__item" data-view="proposals" ${state.activeView === 'proposals' ? 'aria-current="page"' : ''}>
      <ds-icon type="ok-circle"></ds-icon><span>Propositions IA (${pendingCount})</span>
    </button>
    <button type="button" class="v2n-sidebar-nav__item" data-view="explorer" ${state.activeView === 'explorer' ? 'aria-current="page"' : ''}>
      <ds-icon type="folder"></ds-icon><span>Explorateur${conflictCount > 0 ? ` (${conflictCount}!)` : ''}</span>
    </button>
    <button type="button" class="v2n-sidebar-nav__item" data-view="assistant" ${state.activeView === 'assistant' ? 'aria-current="page"' : ''}>
      <ds-icon type="chat"></ds-icon><span>Assistant & Automations</span>
    </button>
    <button type="button" class="v2n-sidebar-nav__item" data-view="settings" ${state.activeView === 'settings' ? 'aria-current="page"' : ''}>
      <ds-icon type="cog"></ds-icon><span>Paramètres</span>
    </button>
  `;
}

function render(): void {
  const root = document.querySelector<HTMLDivElement>('#app');
  if (!root) return;

  const badge = badgeForAvailability(state.status?.llm_status ?? 'primary_local_ready');
  const pendingCount = state.proposals.length;
  const conflictCount = state.conflicts.length;

  root.innerHTML = `
    <div class="v2n-shell">
      <header class="v2n-topbar">
        <ds-title-bar>
          <button id="v2n-menu-btn" slot="before" type="button" class="v2n-icon-btn" aria-label="Ouvrir le menu">
            <ds-icon type="menu"></ds-icon>
          </button>
          <strong>voice2Notes</strong>
          <div slot="after" class="v2n-topbar__actions">
            <button id="v2n-quick-sync" type="button" class="v2n-icon-btn" aria-label="Synchroniser le dépôt Git" ${state.syncing ? 'disabled' : ''}>
              <ds-icon type="arrows-cw"></ds-icon>
              <span class="v2n-desktop-only">${state.syncing ? 'Sync…' : 'Sync'}</span>
            </button>
            ${
              conflictCount > 0
                ? `<ds-badge type="warning" count="${conflictCount}" label="${conflictCount} conflit(s)"></ds-badge>`
                : ''
            }
            ${
              pendingCount > 0
                ? `<ds-badge type="info" count="${pendingCount}" label="${pendingCount} proposition(s) à valider"></ds-badge>`
                : ''
            }
            <ds-badge type="${badge.type}">${badge.text}</ds-badge>
          </div>
        </ds-title-bar>
      </header>

      <ds-sidebar id="v2n-sidebar" h-pos="left" label="Navigation voice2Notes">
        <nav class="v2n-sidebar-nav" aria-label="Vues principales">
          ${renderNavButtons(pendingCount, conflictCount)}
        </nav>
      </ds-sidebar>

      <div class="v2n-workspace">
        <aside class="v2n-desktop-rail" aria-label="Navigation Desktop">
          ${renderNavButtons(pendingCount, conflictCount)}
        </aside>

        <main id="v2n-main" class="v2n-main">
          ${renderActiveViewMarkup()}
        </main>
      </div>

      <nav class="v2n-bottom-tabs" aria-label="Navigation rapide">
        <button type="button" class="v2n-bottom-tabs__btn" data-view="dictaphone" ${state.activeView === 'dictaphone' ? 'aria-current="page"' : ''}>
          <ds-icon type="play"></ds-icon><span>Dicter</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="proposals" ${state.activeView === 'proposals' ? 'aria-current="page"' : ''}>
          <ds-icon type="ok-circle"></ds-icon><span>Valider${pendingCount > 0 ? ` (${pendingCount})` : ''}</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="explorer" ${state.activeView === 'explorer' ? 'aria-current="page"' : ''}>
          <ds-icon type="folder"></ds-icon><span>Notes</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="assistant" ${state.activeView === 'assistant' ? 'aria-current="page"' : ''}>
          <ds-icon type="chat"></ds-icon><span>Assistant</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="settings" ${state.activeView === 'settings' ? 'aria-current="page"' : ''}>
          <ds-icon type="cog"></ds-icon><span>Réglages</span>
        </button>
      </nav>

      <ds-toaster id="v2n-toaster" position="bottom,right" closing-delay="4500"></ds-toaster>
    </div>
  `;

  const sidebar = document.querySelector<HTMLDsSidebarElement>('#v2n-sidebar');
  document.querySelector<HTMLButtonElement>('#v2n-menu-btn')?.addEventListener('click', () => {
    void sidebar?.toggle();
  });
  document.querySelector<HTMLButtonElement>('#v2n-quick-sync')?.addEventListener('click', () => {
    void handleSyncNow();
  });

  document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.view as ViewId | undefined;
      if (!target) return;
      state.activeView = target;
      void sidebar?.hide();
      if (target === 'explorer') {
        void loadExplorerDir(state.currentDir);
      } else if (target === 'proposals') {
        void loadProposals();
      } else if (target === 'assistant') {
        void loadWorkflows();
      } else {
        render();
      }
    });
  });

  const mainEl = document.querySelector<HTMLElement>('#v2n-main');
  if (mainEl) bindActiveViewEvents(mainEl);
}

// Raccourcis clavier Desktop (Phase 3) : Ctrl/Cmd+S (sauver note), Ctrl/Cmd+K (recherche)
window.addEventListener('keydown', (ev) => {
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
  ]);

  if (results[0].status === 'fulfilled') state.config = results[0].value;
  if (results[1].status === 'fulfilled') state.proposals = results[1].value;
  if (results[2].status === 'fulfilled') state.entries = results[2].value;
  if (results[3].status === 'fulfilled') state.conflicts = results[3].value;
  if (results[4].status === 'fulfilled') {
    state.savedWorkflows = results[4].value.saved;
    state.workflowTemplates = results[4].value.templates;
  }
  if (results[5].status === 'fulfilled') {
    nativeVoiceSupported = results[5].value.platformSupported;
  }

  render();

  // Sonde FreeLLMAPI asynchrone non bloquante (ne bloque jamais l'ouverture de la fenêtre).
  void refreshStatus().then(() => render());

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
          if (ev.listening && !state.session) {
            void startDictationSession().then((s) => {
              state.session = s;
              render();
            });
          } else if (!ev.listening && state.session?.status === 'recording') {
            void handleFinishAndOrganize(ev.audioFilePath);
          }
        },
      });
    }
  }
}

void bootstrap().catch((err) => {
  showFatalError('Erreur d’initialisation voice2Notes', err);
});
