import 'dot-stash/dist/css/default.css';
import './styles/main.scss';
import type {} from 'dot-stash';
import { defineCustomElements } from 'dot-stash/loader';
import { listen } from '@tauri-apps/api/event';
import {
  approveProposal,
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
  startDictationSession,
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
} from './services/tauri-bridge';
import {
  getNativeRecorderStatus,
  openAndroidShortcutSettings,
  startNativeListening,
  stopNativeListening,
  subscribeNativeVoiceEvents,
  triggerNativeHaptic,
} from './services/voice-native';
import type {
  AppConfig,
  AppStatus,
  ClassificationProposal,
  DictationSession,
  GitCommitSummary,
  LlmProbeReport,
  NoteDocument,
  PendingProposalBundle,
  RouterAvailability,
  SearchHit,
  VaultEntry,
} from './types';
import { bindDictaphoneEvents, renderDictaphoneView } from './views/dictaphone';
import { bindExplorerEvents, renderExplorerView, type EditorTab } from './views/explorer';
import { bindProposalsEvents, renderProposalsView } from './views/proposals';
import { bindSettingsEvents, renderSettingsView } from './views/settings';

defineCustomElements();

type ViewId = 'dictaphone' | 'proposals' | 'explorer' | 'settings';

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
  probeReport: LlmProbeReport | null;
  probing: boolean;
  savingSettings: boolean;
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
  probeReport: null,
  probing: false,
  savingSettings: false,
};

let recognition: BrowserSpeechRecognition | null = null;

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
  rec.lang = state.config?.voice.language === 'fr' ? 'fr-FR' : (state.config?.voice.language ?? 'fr-FR');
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
    state.entries = await vaultListDir(relDir);
  } catch (err) {
    showToast(`Erreur explorateur : ${String(err)}`);
    state.entries = [];
  }
  render();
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

let nativeVoiceSupported = false;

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
      });
    case 'settings':
      return renderSettingsView({
        config: state.config,
        probeReport: state.probeReport,
        probing: state.probing,
        saving: state.savingSettings,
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
                showToast(
                  inboxPath ? `Conservé dans ${inboxPath}` : 'Proposition rejetée',
                );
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
          onOpenNote: (relPath) => {
            void Promise.all([vaultReadNote(relPath), vaultFileHistory(relPath, 20)])
              .then(([doc, history]) => {
                state.openNote = doc;
                state.fileHistory = history;
                state.editorTab = 'edit';
                state.selectedDiff = null;
                render();
              })
              .catch((err) => showToast(`Impossible d'ouvrir : ${String(err)}`));
          },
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
                state.openNote = await vaultReadNote(rel);
                state.fileHistory = await vaultFileHistory(rel, 20);
                state.editorTab = 'edit';
                render();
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

function render(): void {
  const root = document.querySelector<HTMLDivElement>('#app');
  if (!root) return;

  const badge = badgeForAvailability(state.status?.llm_status ?? 'primary_local_ready');
  const pendingCount = state.proposals.length;

  root.innerHTML = `
    <div class="v2n-shell">
      <header class="v2n-topbar">
        <ds-title-bar>
          <button id="v2n-menu-btn" slot="before" type="button" class="v2n-icon-btn" aria-label="Ouvrir le menu">
            <ds-icon type="menu"></ds-icon>
          </button>
          <strong>voice2Notes</strong>
          <div slot="after" class="v2n-topbar__actions">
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
          <button type="button" class="v2n-sidebar-nav__item" data-view="dictaphone" ${state.activeView === 'dictaphone' ? 'aria-current="page"' : ''}>
            <ds-icon type="play"></ds-icon><span>Dictaphone</span>
          </button>
          <button type="button" class="v2n-sidebar-nav__item" data-view="proposals" ${state.activeView === 'proposals' ? 'aria-current="page"' : ''}>
            <ds-icon type="ok-circle"></ds-icon><span>Propositions IA (${pendingCount})</span>
          </button>
          <button type="button" class="v2n-sidebar-nav__item" data-view="explorer" ${state.activeView === 'explorer' ? 'aria-current="page"' : ''}>
            <ds-icon type="folder"></ds-icon><span>Explorateur</span>
          </button>
          <button type="button" class="v2n-sidebar-nav__item" data-view="settings" ${state.activeView === 'settings' ? 'aria-current="page"' : ''}>
            <ds-icon type="cog"></ds-icon><span>Paramètres</span>
          </button>
        </nav>
      </ds-sidebar>

      <main id="v2n-main" class="v2n-main">
        ${renderActiveViewMarkup()}
      </main>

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
      } else {
        render();
      }
    });
  });

  const mainEl = document.querySelector<HTMLElement>('#v2n-main');
  if (mainEl) bindActiveViewEvents(mainEl);
}

async function bootstrap(): Promise<void> {
  const [status, config, proposals, entries, nativeStatus] = await Promise.all([
    getAppStatus(),
    getConfig(),
    listPendingProposals(),
    vaultListDir(null),
    getNativeRecorderStatus(),
  ]);
  state.status = status;
  state.config = config;
  state.proposals = proposals;
  state.entries = entries;
  nativeVoiceSupported = nativeStatus.platformSupported;

  if (isTauriRuntime()) {
    await listen<string>('voice2notes://utterance', (event) => {
      if (event.payload) void handleFeedUtterance(event.payload);
    });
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

  render();
}

void bootstrap();
