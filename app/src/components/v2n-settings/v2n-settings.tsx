import { Component, Method, State, h } from '@stencil/core';
import {
  checkAppUpdate,
  dockerFreeLlmControl,
  installAppUpdate,
  dockerFreeLlmInstall,
  dockerFreeLlmLogs,
  dockerFreeLlmStatus,
  getConfig,
  openVaultInExplorer,
  pickVaultFolder,
  pluginsGetOverview,
  pluginsInstall,
  pluginsTest,
  pluginsUninstall,
  pluginsUpdateConfig,
  probeLlmInstances,
  probeSingleLlmSource,
  resetLlmUsage,
  saveConfig,
  syncNow,
  downloadSource,
  syncSource,
  syncToSourceOfTruth,
  testStorageSource,
} from '../../services/tauri-bridge';
import {
  THEME_FAMILIES,
  THEME_OPTIONS,
  getThemeFamily,
  getThemeVariant,
  confirmAction,
  getStoreState,
  isDesktopPlatform,
  notifyVaultMutated,
  refreshLlmUsage,
  refreshStatus,
  refreshThemes,
  setConfigState,
  setLlmUsageState,
  showToast,
  subscribeStore,
  type SharedAppState,
} from '../../state/app-store';
import { installNativeApk, openAndroidShortcutSettings, type AndroidShortcutTarget } from '../../services/voice-native';
import type {
  AppConfig,
  BackupTargetConfig,
  CliPluginSpec,
  DockerControlAction,
  DockerFreeLlmStatus,
  ExternalLlmSource,
  InstalledPlugin,
  InstanceDiagnostic,
  LlmProbeReport,
  MultiSyncReport,
  PluginsOverview,
  UpdateInfo,
} from '../../types';

type SettingsTab = 'storage' | 'sources' | 'plugins' | 'voice-app';

interface PluginCliEditState {
  enabled: boolean;
  binary: string;
  argsText: string;
  modelFlag: string;
  versionArgsText: string;
  passViaStdin: boolean;
  defaultModel: string;
  timeoutMs: number;
}

function formatArgsLine(args: string[]): string {
  return args
    .map((a) => {
      if (a === '') return '""';
      if (/\s|"/.test(a)) return `"${a.replace(/"/g, '\\"')}"`;
      return a;
    })
    .join(' ');
}

function parseArgsLine(raw: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === quote) {
        current += quote;
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken) out.push(current);
  return out;
}

type StorageKind = 'git' | 'ftp_backup' | 'google_drive_backup' | 'obsidian_vault';

const STORAGE_LABELS: Record<StorageKind, string> = {
  git: 'Dépôt Git distant',
  ftp_backup: 'FTP',
  google_drive_backup: 'Google Drive',
  obsidian_vault: 'Obsidian',
};

interface ExternalSourcePreset {
  key: string;
  label: string;
  name: string;
  base_url: string;
  model_override: string;
}

const PRESETS: ExternalSourcePreset[] = [
  {
    key: 'freellmapi-local',
    label: 'FreeLLMAPI local (127.0.0.1:3001)',
    name: 'FreeLLMAPI Local',
    base_url: 'http://127.0.0.1:3001/v1',
    model_override: 'auto:smart',
  },
  {
    key: 'freellmapi',
    label: 'FreeLLMAPI distant',
    name: 'FreeLLMAPI Serveur',
    base_url: 'https://freellm.mon-serveur.ts.net/v1',
    model_override: 'auto:smart',
  },
  {
    key: 'groq',
    label: 'Groq',
    name: 'Groq',
    base_url: 'https://api.groq.com/openai/v1',
    model_override: 'llama-3.3-70b-versatile',
  },
  {
    key: 'openrouter',
    label: 'OpenRouter',
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    model_override: 'openrouter/free',
  },
  {
    key: 'gemini',
    label: 'Google Gemini',
    name: 'Google Gemini',
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model_override: 'gemini-2.5-flash',
  },
  {
    key: 'mistral',
    label: 'Mistral',
    name: 'Mistral',
    base_url: 'https://api.mistral.ai/v1',
    model_override: 'mistral-small-latest',
  },
  {
    key: 'ollama',
    label: 'Ollama local',
    name: 'Ollama Local',
    base_url: 'http://127.0.0.1:11434/v1',
    model_override: 'llama3.2',
  },
  {
    key: 'custom',
    label: 'Personnalisée',
    name: 'Source OpenAI externe',
    base_url: 'https://',
    model_override: '',
  },
];

function formatNumber(n: number): string {
  return n.toLocaleString('fr-FR');
}

function formatDate(iso: string | null): string {
  if (!iso) return 'Jamais';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

@Component({
  tag: 'v2n-settings',
  shadow: false,
})
export class V2nSettings {
  @State() shared: SharedAppState = getStoreState();
  @State() draft: AppConfig | null = null;
  @State() activeTab: SettingsTab = 'storage';

  @State() probeReport: LlmProbeReport | null = null;
  @State() singleProbes: Record<string, InstanceDiagnostic> = {};
  @State() probingSourceId: string | null = null;
  @State() probing = false;
  @State() saving = false;
  @State() syncing = false;
  @State() lastSyncReport: MultiSyncReport | null = null;

  @State() newStorageKind: StorageKind | '' = '';
  @State() newStorageName = '';
  @State() newSourceName = '';
  @State() newSourcePreset = '';
  @State() usageDetailed = false;
  @State() busyStorageId: string | null = null;
  @State() storageResults: Record<string, { ok: boolean; text: string }> = {};
  @State() modelDraftBySource: Record<string, string> = {};
  @State() updateInfo: UpdateInfo | null = null;
  @State() checkingUpdate = false;
  @State() installingUpdate = false;
  @State() updateError: string | null = null;

  @State() pluginsOverview: PluginsOverview | null = null;
  @State() pluginsLoading = false;
  @State() pluginBusyId: string | null = null;
  @State() pluginUrlInput = '';
  @State() pluginEdits: Record<string, PluginCliEditState> = {};
  @State() pluginDiagnostics: Record<string, InstanceDiagnostic> = {};

  @State() dockerStatus: DockerFreeLlmStatus | null = null;
  @State() dockerLoading = false;
  @State() dockerBusyAction: string | null = null;
  @State() dockerPort = 3001;
  @State() dockerExposeLan = false;
  @State() dockerAutoConfigure = true;
  @State() dockerOutput: string | null = null;
  @State() dockerLogs: string | null = null;

  private unsubscribe?: () => void;

  connectedCallback(): void {
    this.unsubscribe = subscribeStore((s) => {
      const hadNoConfig = !this.draft && Boolean(s.config);
      this.shared = { ...s };
      if (hadNoConfig && s.config) {
        this.draft = this.normalizeDraft(structuredClone(s.config));
      }
    });
    if (this.shared.config) {
      this.draft = this.normalizeDraft(structuredClone(this.shared.config));
    }
    void refreshLlmUsage();
    void this.loadPluginsOverview();
  }

  disconnectedCallback(): void {
    this.unsubscribe?.();
  }

  private selectTab(tab: SettingsTab, ev?: Event): void {
    if (ev && ev.target !== ev.currentTarget) return;
    this.activeTab = tab;
    if (tab === 'sources') {
      void refreshLlmUsage();
    } else if (tab === 'plugins') {
      void this.loadPluginsOverview();
    }
  }

  private patchDraft(mutator: (cfg: AppConfig) => void): void {
    if (!this.draft) return;
    const copy = structuredClone(this.draft);
    mutator(copy);
    this.draft = copy;
  }

  /** Garantit un `id` stable et un nom sur chaque source de stockage (anciennes configs). */
  private normalizeDraft(cfg: AppConfig): AppConfig {
    cfg.sync.backup_targets = (cfg.sync.backup_targets ?? []).map((t, i) => ({
      ...t,
      id: t.id || `${t.kind}-${i}`,
      name: t.name || STORAGE_LABELS[t.kind as StorageKind] || t.kind,
    }));
    cfg.llm.external_sources = (cfg.llm.external_sources ?? []).map((src) => ({
      ...src,
      preferred_models: src.preferred_models ?? [],
    }));
    cfg.desktop = {
      minimize_to_tray: cfg.desktop?.minimize_to_tray ?? true,
      dictaphone_shortcut: cfg.desktop?.dictaphone_shortcut || 'Ctrl+Shift+Space',
    };
    cfg.voice = {
      ...cfg.voice,
      use_llm_transcription: Boolean(cfg.voice.use_llm_transcription),
    };
    return cfg;
  }

  private patchTarget(id: string, patch: Partial<BackupTargetConfig>): void {
    this.patchDraft((cfg) => {
      const t = cfg.sync.backup_targets.find((x) => x.id === id);
      if (t) Object.assign(t, patch);
    });
  }

  private storageSourceName(id: string): string {
    if (id === 'local') return 'Stockage local';
    if (id === 'git') return 'Dépôt Git distant';
    return this.draft?.sync.backup_targets.find((t) => t.id === id)?.name ?? id;
  }

  private async refreshDockerStatus(syncInputs = false): Promise<void> {
    this.dockerLoading = true;
    try {
      const st = await dockerFreeLlmStatus();
      this.dockerStatus = st;
      if (syncInputs) {
        this.dockerPort = st.port || 3001;
        this.dockerExposeLan = st.host_bind === '0.0.0.0';
      }
    } catch (err) {
      showToast(`Erreur diagnostic Docker : ${String(err)}`, 'error');
    } finally {
      this.dockerLoading = false;
    }
  }

  private async handleDockerInstall(): Promise<void> {
    if (this.dockerPort < 1024 || this.dockerPort > 65535) {
      showToast('Choisis un port compris entre 1024 et 65535 (ex: 3001)', 'warning');
      return;
    }
    this.dockerBusyAction = 'install';
    this.dockerOutput = null;
    try {
      const report = await dockerFreeLlmInstall(
        this.dockerPort,
        this.dockerExposeLan,
        this.dockerAutoConfigure,
      );
      this.dockerStatus = report.status;
      this.dockerOutput = report.output || null;
      if (report.updated_config) {
        this.draft = structuredClone(report.updated_config);
        setConfigState(report.updated_config, null);
      }
      await refreshStatus();
      showToast(
        report.status.api_healthy
          ? `FreeLLMAPI démarré dans Docker sur le port ${report.status.port} !`
          : `Conteneur FreeLLMAPI lancé (port ${report.status.port}) — démarrage en cours…`,
        report.status.api_healthy ? 'success' : 'warning',
      );
    } catch (err) {
      this.dockerOutput = String(err);
      showToast(`Installation Docker impossible : ${String(err)}`, 'error');
    } finally {
      this.dockerBusyAction = null;
    }
  }

  private async handleDockerControl(
    action: DockerControlAction,
    removeVolume = false,
  ): Promise<void> {
    if (action === 'remove') {
      const ok = await confirmAction({
        title: removeVolume
          ? 'Supprimer FreeLLMAPI et ses données ?'
          : 'Supprimer le conteneur FreeLLMAPI ?',
        message: removeVolume
          ? 'Le conteneur ET le volume Docker (clés API FreeLLMAPI) seront définitivement supprimés.'
          : 'Le conteneur Docker sera supprimé, mais tes clés enregistrées dans le volume freellmapi-data seront conservées.',
        confirmLabel: 'Supprimer',
        danger: true,
      });
      if (!ok) return;
    }

    this.dockerBusyAction = action;
    this.dockerOutput = null;
    try {
      const report = await dockerFreeLlmControl(action, removeVolume);
      this.dockerStatus = report.status;
      this.dockerOutput = report.output || null;
      await refreshStatus();
      const labels: Record<DockerControlAction, string> = {
        start: 'FreeLLMAPI démarré',
        stop: 'FreeLLMAPI arrêté',
        restart: 'FreeLLMAPI redémarré',
        update: 'Image FreeLLMAPI mise à jour',
        remove: 'Conteneur FreeLLMAPI supprimé',
      };
      showToast(labels[action], 'success');
    } catch (err) {
      this.dockerOutput = String(err);
      showToast(`Erreur Docker (${action}) : ${String(err)}`, 'error');
    } finally {
      this.dockerBusyAction = null;
    }
  }

  private async handleLoadDockerLogs(): Promise<void> {
    this.dockerBusyAction = 'logs';
    try {
      const logs = await dockerFreeLlmLogs(100);
      this.dockerLogs = logs || '(aucun log pour le moment)';
    } catch (err) {
      showToast(`Impossible de lire les logs : ${String(err)}`, 'error');
    } finally {
      this.dockerBusyAction = null;
    }
  }

  private async handleSave(ev?: Event, notifySuccess = Boolean(ev)): Promise<AppConfig | null> {
    ev?.preventDefault();
    if (!this.draft) return null;
    if (!this.draft.vault_path.trim()) {
      this.activeTab = 'storage';
      showToast('Le dossier local du dépôt Git est requis.', 'warning');
      return null;
    }
    if (!this.draft.git_author.name.trim() || !this.draft.git_author.email.trim()) {
      this.activeTab = 'storage';
      showToast("Le nom et l'email d'auteur Git sont requis.", 'warning');
      return null;
    }

    this.saving = true;
    try {
      const saved = await saveConfig(this.draft);
      this.draft = this.normalizeDraft(structuredClone(saved));
      setConfigState(saved, null);
      await refreshThemes();
      await refreshStatus();
      notifyVaultMutated();
      if (notifySuccess) showToast('Paramètres enregistrés', 'success');
      return saved;
    } catch (err) {
      showToast(`Erreur sauvegarde : ${String(err)}`, 'error');
      return null;
    } finally {
      this.saving = false;
    }
  }

  private async handleProbeAll(): Promise<void> {
    if (!this.draft) return;
    this.probing = true;
    try {
      const saved = await this.handleSave();
      if (!saved) return;
      const report = await probeLlmInstances();
      this.probeReport = report;
      const updatedMap = { ...this.singleProbes };
      for (const ext of report.externals) {
        updatedMap[ext.id] = ext.diagnostic;
      }
      this.singleProbes = updatedMap;
      await refreshStatus();
      await refreshLlmUsage();
      const okCount = report.externals.filter(
        (e) => e.diagnostic.reachable && !e.diagnostic.error,
      ).length;
      showToast(
        okCount > 0
          ? `✓ ${okCount} source(s) LLM prête(s) — voir le détail ci-dessous`
          : '✗ Aucune source LLM joignable — voir les diagnostics ci-dessous',
        okCount > 0 ? 'success' : 'warning',
      );
    } catch (err) {
      showToast(`Erreur test LLM : ${String(err)}`, 'error');
    } finally {
      this.probing = false;
    }
  }

  private async handleProbeSingle(src: ExternalLlmSource): Promise<void> {
    this.probingSourceId = src.id;
    try {
      const diag = await probeSingleLlmSource(src);
      this.singleProbes = { ...this.singleProbes, [src.id]: diag };
      showToast(
        diag.reachable && !diag.error
          ? `✓ ${src.name} : connecté (${diag.total_ready_models} modèle(s) listé(s))`
          : `✗ ${src.name} : ${diag.error ?? 'injoignable'}`,
        diag.reachable && !diag.error ? 'success' : 'error',
      );
    } catch (err) {
      showToast(`Erreur test ${src.name} : ${String(err)}`, 'error');
    } finally {
      this.probingSourceId = null;
    }
  }

  private addLlmSource(): void {
    const preset = PRESETS.find((p) => p.key === this.newSourcePreset) ?? PRESETS.find((p) => p.key === 'custom') ?? PRESETS[PRESETS.length - 1];
    const name = this.newSourceName.trim() || preset.name;
    this.patchDraft((cfg) => {
      const list = [...(cfg.llm.external_sources ?? [])];
      list.push({
        id: `ext-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        base_url: preset.base_url,
        api_key: '',
        model_override: preset.model_override || null,
        preferred_models: [],
        enabled: true,
        timeout_ms: 8000,
      });
      cfg.llm.external_sources = list;
    });
    this.newSourceName = '';
    showToast(`Source « ${name} » ajoutée — renseigne sa clé API puis enregistre`);
  }

  private async removeExternal(src: ExternalLlmSource): Promise<void> {
    const ok = await confirmAction({
      title: `Supprimer la source « ${src.name} » ?`,
      message: 'Cette source sera retirée de la liste des sources IA.',
      confirmLabel: 'Supprimer',
      danger: true,
    });
    if (!ok) return;
    this.patchDraft((cfg) => {
      cfg.llm.external_sources = (cfg.llm.external_sources ?? []).filter((s) => s.id !== src.id);
    });
    const next = { ...this.singleProbes };
    delete next[src.id];
    this.singleProbes = next;
    showToast('Source supprimée (clique sur Enregistrer pour sauvegarder)');
  }

  private moveExternal(id: string, delta: -1 | 1): void {
    this.patchDraft((cfg) => {
      const list = [...(cfg.llm.external_sources ?? [])];
      const idx = list.findIndex((s) => s.id === id);
      const nextIdx = idx + delta;
      if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return;
      const [item] = list.splice(idx, 1);
      list.splice(nextIdx, 0, item);
      cfg.llm.external_sources = list;
    });
  }

  private async handlePickFolder(): Promise<void> {
    try {
      const picked = await pickVaultFolder();
      if (!picked || !this.draft) return;
      this.patchDraft((cfg) => {
        cfg.vault_path = picked;
      });
      await this.handleSave();
      showToast('Dossier du dépôt Git mis à jour', 'success');
    } catch (err) {
      showToast(`Erreur sélecteur de dossier : ${String(err)}`, 'error');
    }
  }

  private async handleSync(): Promise<void> {
    const ok = await confirmAction({
      title: 'Synchroniser toutes les sources ?',
      message:
        'Le stockage local sera synchronisé avec toutes les sources activées (les changements distants sont importés, les changements locaux envoyés).',
      confirmLabel: 'Synchroniser',
    });
    if (!ok) return;
    this.syncing = true;
    try {
      await this.handleSave();
      const report = await syncNow();
      this.lastSyncReport = report;
      notifyVaultMutated();
      showToast('Synchronisation terminée', 'success');
    } catch (err) {
      showToast(`Erreur synchro : ${String(err)}`, 'error');
    } finally {
      this.syncing = false;
    }
  }

  private async handleResetUsage(): Promise<void> {
    const ok = await confirmAction({
      title: 'Réinitialiser les compteurs LLM ?',
      message: 'L’historique cumulé de requêtes et tokens par modèle sera remis à zéro.',
      confirmLabel: 'Réinitialiser',
      danger: true,
    });
    if (!ok) return;
    try {
      const empty = await resetLlmUsage();
      setLlmUsageState(empty);
      showToast('Compteurs réinitialisés');
    } catch (err) {
      showToast(`Erreur : ${String(err)}`, 'error');
    }
  }

  // ==========================================================================
  // Actions invocables via <ds-trigger target="#v2n-settings" action="...">
  // ==========================================================================

  @Method()
  async saveSettings(): Promise<void> {
    await this.handleSave(undefined, true);
  }

  @Method()
  async probeAll(): Promise<void> {
    await this.handleProbeAll();
  }

  @Method()
  async probeSingleById(sourceId: string): Promise<void> {
    const src = this.draft?.llm.external_sources?.find((s) => s.id === sourceId);
    if (src) await this.handleProbeSingle(src);
  }

  @Method()
  async addLlmSourceFromForm(): Promise<void> {
    this.addLlmSource();
  }

  @Method()
  async toggleUsageDetail(): Promise<void> {
    this.usageDetailed = !this.usageDetailed;
  }

  @Method()
  async addStorageSource(): Promise<void> {
    const kind = this.newStorageKind;
    if (!kind) {
      showToast('Choisis le type de source à ajouter', 'warning');
      return;
    }
    const name = this.newStorageName.trim() || STORAGE_LABELS[kind];
    this.patchDraft((cfg) => {
      if (kind === 'git') {
        cfg.sync.primary_mode = 'git_remote';
        cfg.sync.git_remote = { remote_url: '', branch: 'main', auto_push: true, auth_token: null };
        return;
      }
      cfg.sync.backup_targets = [
        ...cfg.sync.backup_targets,
        {
          id: `st-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name,
          kind,
          endpoint: '',
          remote_dir: kind === 'ftp_backup' ? '/voice2notes' : '',
          enabled: true,
          username: null,
          secret: null,
        },
      ];
    });
    this.newStorageKind = '';
    this.newStorageName = '';
    showToast(`Source « ${name} » ajoutée — renseigne ses paramètres puis enregistre`);
  }

  @Method()
  async removeStorageSource(id: string): Promise<void> {
    const ok = await confirmAction({
      title: `Retirer « ${this.storageSourceName(id)} » ?`,
      message: 'Les paramètres de cette source seront supprimés. Le stockage local n’est pas modifié.',
      confirmLabel: 'Retirer',
      danger: true,
    });
    if (!ok) return;
    this.patchDraft((cfg) => {
      if (id === 'git') cfg.sync.git_remote = null;
      else cfg.sync.backup_targets = cfg.sync.backup_targets.filter((t) => t.id !== id);
      if (cfg.sync.source_of_truth === id) cfg.sync.source_of_truth = 'local';
    });
  }

  @Method()
  async setTruthSource(id: string): Promise<void> {
    this.patchDraft((cfg) => {
      cfg.sync.source_of_truth = id;
    });
    showToast(`« ${this.storageSourceName(id)} » est la source de vérité (pense à enregistrer)`);
  }

  @Method()
  async syncStorageSource(id: string, download = false): Promise<void> {
    const name = this.storageSourceName(id);
    const ok = await confirmAction({
      title: download ? `Télécharger le contenu de « ${name} » ?` : `Synchroniser « ${name} » ?`,
      message: download
        ? 'Les fichiers présents sur cette source mais absents (ou modifiés) en local seront importés dans le stockage local. Les conflits sont conservés sous forme de copies.'
        : 'Les changements distants seront importés et les changements locaux envoyés vers cette source.',
      confirmLabel: download ? 'Télécharger' : 'Synchroniser',
    });
    if (!ok) return;
    this.busyStorageId = id;
    try {
      const saved = await this.handleSave();
      if (!saved) return;
      const report = download ? await downloadSource(id) : await syncSource(id);
      notifyVaultMutated();
      const text = `${report.pulled_files} reçu(s), ${report.pushed_files} envoyé(s), ${report.conflicts.length} conflit(s)`;
      this.storageResults = { ...this.storageResults, [id]: { ok: true, text } };
      showToast(`✓ ${name} : ${text}`, report.conflicts.length > 0 ? 'warning' : 'success');
      await refreshStatus();
    } catch (err) {
      this.storageResults = { ...this.storageResults, [id]: { ok: false, text: String(err) } };
      showToast(`✗ ${name} : ${String(err)}`, 'error');
    } finally {
      this.busyStorageId = null;
    }
  }

  @Method()
  async downloadStorageSource(id: string): Promise<void> {
    await this.syncStorageSource(id, true);
  }

  @Method()
  async testStorageSourceById(id: string): Promise<void> {
    const name = this.storageSourceName(id);
    this.busyStorageId = id;
    try {
      const saved = await this.handleSave();
      if (!saved) return;
      await testStorageSource(id);
      this.storageResults = { ...this.storageResults, [id]: { ok: true, text: 'Connexion réussie' } };
      showToast(`✓ ${name} : connexion réussie`, 'success');
    } catch (err) {
      this.storageResults = { ...this.storageResults, [id]: { ok: false, text: String(err) } };
      showToast(`✗ ${name} : ${String(err)}`, 'error');
    } finally {
      this.busyStorageId = null;
    }
  }

  @Method()
  async syncToTruth(): Promise<void> {
    const truth = this.draft?.sync.source_of_truth ?? 'local';
    const name = this.storageSourceName(truth);
    const ok = await confirmAction({
      title: `Synchroniser sur la source de vérité « ${name} » ?`,
      message:
        'Le contenu de la source de vérité est d’abord importé dans le stockage local, puis propagé vers toutes les autres sources activées.',
      confirmLabel: 'Synchroniser',
    });
    if (!ok) return;
    this.syncing = true;
    try {
      const saved = await this.handleSave();
      if (!saved) return;
      const report = await syncToSourceOfTruth();
      this.lastSyncReport = report;
      notifyVaultMutated();
      await refreshStatus();
      showToast(
        report.warnings.length > 0 ? `Terminé avec avertissements : ${report.warnings.join(' ')}` : `Sources alignées sur « ${name} »`,
        report.warnings.length > 0 ? 'warning' : 'success',
      );
    } catch (err) {
      showToast(`Erreur synchro : ${String(err)}`, 'error');
    } finally {
      this.syncing = false;
    }
  }

  @Method()
  async pickStorageFolder(id: string): Promise<void> {
    try {
      const picked = await pickVaultFolder();
      if (picked) this.patchTarget(id, { endpoint: picked });
    } catch (err) {
      showToast(`Erreur sélecteur de dossier : ${String(err)}`, 'error');
    }
  }

  @Method()
  async moveExternalById(sourceId: string, delta: -1 | 1): Promise<void> {
    this.moveExternal(sourceId, delta);
  }

  @Method()
  async removeExternalById(sourceId: string): Promise<void> {
    const src = this.draft?.llm.external_sources?.find((s) => s.id === sourceId);
    if (src) await this.removeExternal(src);
  }

  @Method()
  async setLocalUrl(url: string): Promise<void> {
    this.patchDraft((c) => {
      c.llm.primary_local.base_url = url;
    });
  }

  @Method()
  async pickFolder(): Promise<void> {
    await this.handlePickFolder();
  }

  @Method()
  async openVault(): Promise<void> {
    try {
      await openVaultInExplorer();
    } catch (err) {
      showToast(`Impossible d'ouvrir : ${String(err)}`, 'error');
    }
  }

  @Method()
  async syncVault(): Promise<void> {
    await this.handleSync();
  }

  @Method()
  async resetUsage(): Promise<void> {
    await this.handleResetUsage();
  }

  @Method()
  async refreshDocker(): Promise<void> {
    await this.refreshDockerStatus(false);
  }

  @Method()
  async dockerInstall(): Promise<void> {
    await this.handleDockerInstall();
  }

  @Method()
  async dockerControl(action: DockerControlAction, removeVolume = false): Promise<void> {
    await this.handleDockerControl(action, removeVolume);
  }

  @Method()
  async loadDockerLogs(): Promise<void> {
    await this.handleLoadDockerLogs();
  }

  private formatCapturedShortcut(ev: KeyboardEvent): string | null {
    const key = ev.key;
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(key)) return null;
    const parts: string[] = [];
    if (ev.ctrlKey) parts.push('Ctrl');
    if (ev.shiftKey) parts.push('Shift');
    if (ev.altKey) parts.push('Alt');
    if (ev.metaKey) parts.push('Super');
    let main = '';
    if (ev.code === 'Space' || key === ' ') main = 'Space';
    else if (/^F([1-9]|1[0-2])$/i.test(key)) main = key.toUpperCase();
    else if (key.length === 1 && /[a-z0-9]/i.test(key)) main = key.toUpperCase();
    else if (key === 'Enter' || key === 'Tab' || key === 'Escape') main = key;
    else return null;
    parts.push(main);
    return parts.join('+');
  }

  private getModelsForSource(src: ExternalLlmSource): string[] {
    const diag =
      this.singleProbes[src.id] ??
      this.probeReport?.externals.find((e) => e.id === src.id)?.diagnostic;
    const fromDiag = diag?.available_models?.length
      ? diag.available_models
      : diag?.competent_ready_models ?? [];
    const base = ['auto', 'auto:smart', 'auto:fast', 'auto:balanced', 'auto:reliable'];
    const merged: string[] = [];
    for (const m of [...base, ...fromDiag]) {
      if (m && !merged.includes(m)) merged.push(m);
    }
    return merged;
  }

  @Method()
  async addPreferredModel(sourceId: string): Promise<void> {
    const chosen = (this.modelDraftBySource[sourceId] ?? '').trim();
    if (!chosen) {
      showToast('Choisis ou saisis un modèle à ajouter', 'warning');
      return;
    }
    this.patchDraft((c) => {
      const t = c.llm.external_sources?.find((x) => x.id === sourceId);
      if (!t) return;
      const list = [...(t.preferred_models ?? [])];
      if (!list.includes(chosen)) list.push(chosen);
      t.preferred_models = list;
    });
    this.modelDraftBySource = { ...this.modelDraftBySource, [sourceId]: '' };
  }

  @Method()
  async movePreferredModel(sourceId: string, index: number, delta: -1 | 1): Promise<void> {
    this.patchDraft((c) => {
      const t = c.llm.external_sources?.find((x) => x.id === sourceId);
      if (!t || !t.preferred_models) return;
      const list = [...t.preferred_models];
      const nextIdx = index + delta;
      if (index < 0 || nextIdx < 0 || nextIdx >= list.length) return;
      const [item] = list.splice(index, 1);
      list.splice(nextIdx, 0, item);
      t.preferred_models = list;
    });
  }

  @Method()
  async removePreferredModel(sourceId: string, index: number): Promise<void> {
    this.patchDraft((c) => {
      const t = c.llm.external_sources?.find((x) => x.id === sourceId);
      if (!t || !t.preferred_models) return;
      t.preferred_models = t.preferred_models.filter((_, i) => i !== index);
    });
  }

  @Method()
  async resetDictaphoneShortcut(): Promise<void> {
    this.patchDraft((c) => {
      c.desktop = {
        minimize_to_tray: c.desktop?.minimize_to_tray ?? true,
        dictaphone_shortcut: 'Ctrl+Shift+Space',
      };
    });
    showToast('Raccourci réinitialisé : Ctrl+Shift+Space (pense à enregistrer)');
  }

  @Method()
  async checkForUpdates(): Promise<void> {
    this.checkingUpdate = true;
    this.updateError = null;
    try {
      const info = await checkAppUpdate();
      this.updateInfo = info;
      if (info.update_available) {
        showToast(`Nouvelle version v${info.latest_version} disponible !`, 'success');
      } else {
        showToast(`Tu utilises déjà la dernière version (v${info.current_version})`);
      }
    } catch (err) {
      this.updateError = String(err);
      showToast(`Erreur vérification mise à jour : ${String(err)}`, 'error');
    } finally {
      this.checkingUpdate = false;
    }
  }

  @Method()
  async installUpdateNow(): Promise<void> {
    const info = this.updateInfo;
    if (!info || !info.asset_url || !info.asset_name) {
      showToast('Aucun installeur disponible pour cette plateforme dans la release.', 'warning');
      return;
    }
    const ok = await confirmAction({
      title: `Installer la mise à jour v${info.latest_version} ?`,
      message:
        'La mise à jour s’installe en place sans supprimer tes notes ni tes paramètres.',
      confirmLabel: 'Mettre à jour',
    });
    if (!ok) return;

    this.installingUpdate = true;
    this.updateError = null;
    try {
      const res = await installAppUpdate(info.asset_url, info.asset_name, info.sha256);
      if (res.action === 'android_install_apk' && res.file_path) {
        await installNativeApk(res.file_path);
      }
      showToast(res.message, 'success');
    } catch (err) {
      this.updateError = String(err);
      showToast(`Erreur mise à jour : ${String(err)}`, 'error');
    } finally {
      this.installingUpdate = false;
    }
  }

  @Method()
  async openAndroidShortcut(target: AndroidShortcutTarget): Promise<void> {
    try {
      await openAndroidShortcutSettings(target);
    } catch (err) {
      showToast(`Impossible d'ouvrir : ${String(err)}`, 'error');
    }
  }

  private syncPluginEdits(installed: InstalledPlugin[]): void {
    const next: Record<string, PluginCliEditState> = {};
    for (const p of installed) {
      const cli = p.manifest.cli;
      next[p.manifest.id] = {
        enabled: p.enabled,
        binary: cli?.binary ?? '',
        argsText: formatArgsLine(cli?.args ?? []),
        modelFlag: cli?.model_flag ?? '',
        versionArgsText: formatArgsLine(cli?.version_args ?? ['--version']),
        passViaStdin: cli?.pass_prompt_via_stdin ?? true,
        defaultModel: cli?.default_model ?? '',
        timeoutMs: cli?.timeout_ms ?? 90000,
      };
    }
    this.pluginEdits = next;
  }

  private patchPluginEdit(pluginId: string, patch: Partial<PluginCliEditState>): void {
    const current = this.pluginEdits[pluginId];
    if (!current) return;
    this.pluginEdits = {
      ...this.pluginEdits,
      [pluginId]: { ...current, ...patch },
    };
  }

  private async loadPluginsOverview(): Promise<void> {
    this.pluginsLoading = true;
    try {
      const overview = await pluginsGetOverview();
      this.pluginsOverview = overview;
      this.syncPluginEdits(overview.installed);
    } catch (err) {
      showToast(`Erreur chargement plugins : ${String(err)}`, 'error');
    } finally {
      this.pluginsLoading = false;
    }
  }

  private async reloadConfigAfterPluginChange(): Promise<void> {
    const latest = await getConfig();
    this.draft = this.normalizeDraft(structuredClone(latest));
    setConfigState(latest, null);
    await refreshStatus();
  }

  private buildCliSpecFromEdit(
    plugin: InstalledPlugin,
    edit: PluginCliEditState,
  ): CliPluginSpec | null {
    if (!plugin.manifest.cli) return null;
    const versionArgs = parseArgsLine(edit.versionArgsText);
    return {
      binary: edit.binary.trim() || plugin.manifest.cli.binary,
      args: parseArgsLine(edit.argsText),
      model_flag: edit.modelFlag.trim() || null,
      version_args: versionArgs.length > 0 ? versionArgs : ['--version'],
      pass_prompt_via_stdin: edit.passViaStdin,
      default_model: edit.defaultModel.trim(),
      timeout_ms: Math.max(30000, Number(edit.timeoutMs) || 90000),
    };
  }

  @Method()
  async openPluginsTab(): Promise<void> {
    this.activeTab = 'plugins';
    await this.loadPluginsOverview();
  }

  @Method()
  async refreshPlugins(): Promise<void> {
    await this.loadPluginsOverview();
    showToast('Catalogue des plugins actualisé');
  }

  @Method()
  async installPluginById(pluginId: string): Promise<void> {
    this.pluginBusyId = pluginId;
    try {
      const installed = await pluginsInstall(pluginId);
      await this.loadPluginsOverview();
      await this.reloadConfigAfterPluginChange();
      showToast(
        installed.linked_source_id
          ? `Plugin « ${installed.manifest.name} » installé et ajouté dans Sources IA !`
          : `Plugin « ${installed.manifest.name} » installé !`,
        'success',
      );
    } catch (err) {
      showToast(`Installation plugin impossible : ${String(err)}`, 'error');
    } finally {
      this.pluginBusyId = null;
    }
  }

  @Method()
  async installPluginFromUrl(): Promise<void> {
    const url = this.pluginUrlInput.trim();
    if (!url || (!url.startsWith('https://') && !url.startsWith('http://'))) {
      showToast('Saisis une URL valide vers un manifeste plugin.json (https://...)', 'warning');
      return;
    }
    this.pluginBusyId = '__url__';
    try {
      const installed = await pluginsInstall(url);
      this.pluginUrlInput = '';
      await this.loadPluginsOverview();
      await this.reloadConfigAfterPluginChange();
      showToast(`Plugin « ${installed.manifest.name} » téléchargé et installé !`, 'success');
    } catch (err) {
      showToast(`Téléchargement plugin impossible : ${String(err)}`, 'error');
    } finally {
      this.pluginBusyId = null;
    }
  }

  @Method()
  async uninstallPluginById(pluginId: string): Promise<void> {
    const existing = this.pluginsOverview?.installed.find((p) => p.manifest.id === pluginId);
    const label = existing?.manifest.name ?? pluginId;
    const ok = await confirmAction({
      title: `Désinstaller le plugin « ${label} » ?`,
      message:
        'Le plugin sera supprimé du disque et sa source CLI associée sera retirée des Sources IA.',
      confirmLabel: 'Désinstaller',
      danger: true,
    });
    if (!ok) return;

    this.pluginBusyId = pluginId;
    try {
      await pluginsUninstall(pluginId);
      const nextDiags = { ...this.pluginDiagnostics };
      delete nextDiags[pluginId];
      this.pluginDiagnostics = nextDiags;
      await this.loadPluginsOverview();
      await this.reloadConfigAfterPluginChange();
      showToast(`Plugin « ${label} » désinstallé`, 'success');
    } catch (err) {
      showToast(`Désinstallation impossible : ${String(err)}`, 'error');
    } finally {
      this.pluginBusyId = null;
    }
  }

  @Method()
  async savePluginConfig(pluginId: string): Promise<void> {
    const existing = this.pluginsOverview?.installed.find((p) => p.manifest.id === pluginId);
    const edit = this.pluginEdits[pluginId];
    if (!existing || !edit) return;

    this.pluginBusyId = pluginId;
    try {
      const cli = this.buildCliSpecFromEdit(existing, edit);
      await pluginsUpdateConfig(pluginId, edit.enabled, cli);
      await this.loadPluginsOverview();
      await this.reloadConfigAfterPluginChange();
      showToast(`Configuration de « ${existing.manifest.name} » enregistrée`, 'success');
    } catch (err) {
      showToast(`Sauvegarde plugin impossible : ${String(err)}`, 'error');
    } finally {
      this.pluginBusyId = null;
    }
  }

  @Method()
  async testPluginById(pluginId: string): Promise<void> {
    const existing = this.pluginsOverview?.installed.find((p) => p.manifest.id === pluginId);
    const edit = this.pluginEdits[pluginId];
    if (!existing) return;

    this.pluginBusyId = pluginId;
    try {
      if (edit && existing.manifest.cli) {
        const cli = this.buildCliSpecFromEdit(existing, edit);
        await pluginsUpdateConfig(pluginId, edit.enabled, cli);
        await this.reloadConfigAfterPluginChange();
      }
      const diag = await pluginsTest(pluginId);
      this.pluginDiagnostics = { ...this.pluginDiagnostics, [pluginId]: diag };
      showToast(
        diag.reachable && !diag.error
          ? `✓ ${existing.manifest.name} : CLI opérationnel`
          : `✗ ${existing.manifest.name} : ${diag.error ?? 'CLI introuvable'}`,
        diag.reachable && !diag.error ? 'success' : 'error',
      );
    } catch (err) {
      showToast(`Erreur test ${existing.manifest.name} : ${String(err)}`, 'error');
    } finally {
      this.pluginBusyId = null;
    }
  }

  private renderDiagnosticAlert(label: string, diag: InstanceDiagnostic) {
    const ok = diag.reachable && !diag.error;
    const type = ok ? 'success' : 'error';
    const firstModel = diag.available_models?.[0] ?? diag.competent_ready_models?.[0] ?? '';
    const text = ok
      ? firstModel.startsWith('cli:')
        ? `OK — CLI détecté (${firstModel.slice(4)}).`
        : `OK — source joignable (${diag.total_ready_models} modèle(s) listé(s)).`
      : `Échec : ${diag.error ?? 'source injoignable'}`;
    return (
      <ds-alert key={`diag-${label}-${text}`} dismissible type={type} heading={label}>
        {text}
      </ds-alert>
    );
  }

  private renderPluginsTab() {
    const overview = this.pluginsOverview;
    const installed = overview?.installed ?? [];
    const catalog = overview?.catalog ?? [];
    const desktop = isDesktopPlatform();

    return (
      <div class="v2n-stack">
        <ds-block section class="v2n-card" label="Gestionnaire de plugins">
          <div class="v2n-stack">
            <div class="v2n-list-header">
              <div>
                <ds-title block>
                  <h2>Plugins &amp; fournisseurs CLI (sans API HTTP)</h2>
                </ds-title>
                <p class="v2n-muted">
                  Télécharge et installe des plugins pour piloter des modèles locaux ou des outils
                  CLI (Antigravity, Gemini, Claude, Claude Code, OpenCode) directement sans clé API.
                  Chaque plugin CLI installé apparaît automatiquement dans l'onglet{' '}
                  <strong>Sources</strong> où tu peux définir son ordre de priorité.
                </p>
              </div>
              <div class="v2n-actions-row">
                {overview && (
                  <ds-badge type={overview.registry_online ? 'success' : 'info'}>
                    {overview.registry_online ? 'Catalogue en ligne' : 'Catalogue embarqué'}
                  </ds-badge>
                )}
                <ds-trigger
                  target="#v2n-settings"
                  action="refreshPlugins"
                  type="button"
                  mods="sm,stl-2"
                  disabled={this.pluginsLoading}
                >
                  <ds-icon type="arrows-cw"></ds-icon>
                  <span>{this.pluginsLoading ? 'Chargement…' : 'Actualiser'}</span>
                </ds-trigger>
              </div>
            </div>

            {!desktop && (
              <ds-alert dismissible type="warning" heading="Plateforme mobile">
                Les plugins CLI exécutent des programmes locaux (ordinateur Windows/Linux/macOS).
                Sur Android, utilise de préférence les sources HTTP dans l'onglet Sources.
              </ds-alert>
            )}

            <div class="v2n-path-row">
              <ds-field label="Installer un plugin tiers depuis une URL (plugin.json)">
                <input
                  type="url"
                  value={this.pluginUrlInput}
                  placeholder="https://exemple.com/mon-plugin/plugin.json"
                  onInput={(ev) => (this.pluginUrlInput = (ev.target as HTMLInputElement).value)}
                />
              </ds-field>
              <div class="v2n-actions-row">
                <ds-trigger
                  target="#v2n-settings"
                  action="installPluginFromUrl"
                  type="button"
                  mods="sm,stl-1"
                  disabled={this.pluginBusyId === '__url__' || !this.pluginUrlInput.trim()}
                >
                  <ds-icon type="down"></ds-icon>
                  <span>
                    {this.pluginBusyId === '__url__'
                      ? 'Téléchargement…'
                      : 'Télécharger & installer'}
                  </span>
                </ds-trigger>
              </div>
            </div>
          </div>
        </ds-block>

        <ds-block section class="v2n-card" label="Plugins installés">
          <div class="v2n-stack">
            <ds-title block>
              <h2>Plugins installés ({installed.length})</h2>
            </ds-title>
            {installed.length > 0 ? (
              <div class="v2n-stack">
                {installed.map((plugin) => {
                  const id = plugin.manifest.id;
                  const edit = this.pluginEdits[id];
                  const busy = this.pluginBusyId === id;
                  const diag = this.pluginDiagnostics[id];
                  return (
                    <div class="v2n-subform" key={id}>
                      <div class="v2n-list-header">
                        <div class="v2n-actions-row">
                          <ds-badge type="success">
                            {plugin.manifest.category === 'llm_cli' ? 'CLI' : plugin.manifest.category}
                          </ds-badge>
                          <strong>{plugin.manifest.name}</strong>
                          <span class="v2n-muted">v{plugin.manifest.version}</span>
                          {plugin.linked_source_id && (
                            <ds-badge type="info">Source IA active</ds-badge>
                          )}
                        </div>
                        <div class="v2n-actions-row">
                          {plugin.manifest.cli && (
                            <ds-trigger
                              target="#v2n-settings"
                              action={`testPluginById:${JSON.stringify([id])}`}
                              type="button"
                              mods="xs,stl-2"
                              disabled={busy}
                            >
                              <ds-icon type="ok-circle"></ds-icon>
                              <span>{busy ? 'Test…' : 'Tester le CLI'}</span>
                            </ds-trigger>
                          )}
                          <ds-trigger
                            target="#v2n-settings"
                            action={`savePluginConfig:${JSON.stringify([id])}`}
                            type="button"
                            mods="xs,stl-1"
                            disabled={busy}
                          >
                            <ds-icon type="ok"></ds-icon>
                            <span>Enregistrer</span>
                          </ds-trigger>
                          <ds-trigger
                            target="#v2n-settings"
                            action={`uninstallPluginById:${JSON.stringify([id])}`}
                            type="button"
                            mods="xs,stl-1,danger"
                            disabled={busy}
                            label="Désinstaller"
                          >
                            <ds-icon type="trash"></ds-icon>
                          </ds-trigger>
                        </div>
                      </div>

                      {plugin.manifest.description && (
                        <p class="v2n-muted">{plugin.manifest.description}</p>
                      )}
                      {plugin.manifest.install_hint && (
                        <p class="v2n-muted">
                          Prérequis CLI : <code>{plugin.manifest.install_hint}</code>
                        </p>
                      )}

                      {edit && (
                        <div class="v2n-stack">
                          <label class="v2n-checkbox-row">
                            <input
                              type="checkbox"
                              checked={edit.enabled}
                              onChange={(ev) =>
                                this.patchPluginEdit(id, {
                                  enabled: (ev.target as HTMLInputElement).checked,
                                })
                              }
                            />
                            <span>Plugin activé dans la chaîne de sources IA</span>
                          </label>

                          {plugin.manifest.cli && (
                            <div class="v2n-stack">
                              <div class="v2n-grid-2">
                                <ds-field label="Commande / binaire CLI (ou chemin complet)">
                                  <input
                                    type="text"
                                    value={edit.binary}
                                    placeholder="agy / gemini / claude / opencode"
                                    onInput={(ev) =>
                                      this.patchPluginEdit(id, {
                                        binary: (ev.target as HTMLInputElement).value,
                                      })
                                    }
                                  />
                                </ds-field>
                                <ds-field label="Modèle par défaut (optionnel)">
                                  <input
                                    type="text"
                                    value={edit.defaultModel}
                                    placeholder="Laisser vide pour le modèle par défaut du CLI"
                                    onInput={(ev) =>
                                      this.patchPluginEdit(id, {
                                        defaultModel: (ev.target as HTMLInputElement).value,
                                      })
                                    }
                                  />
                                </ds-field>
                              </div>

                              <div class="v2n-grid-2">
                                <ds-field label="Arguments CLI (supporte {{prompt}}, {{model}})">
                                  <input
                                    type="text"
                                    value={edit.argsText}
                                    placeholder='-p ""'
                                    onInput={(ev) =>
                                      this.patchPluginEdit(id, {
                                        argsText: (ev.target as HTMLInputElement).value,
                                      })
                                    }
                                  />
                                </ds-field>
                                <ds-field label="Option CLI pour le modèle (ex. --model ou -m)">
                                  <input
                                    type="text"
                                    value={edit.modelFlag}
                                    placeholder="--model"
                                    onInput={(ev) =>
                                      this.patchPluginEdit(id, {
                                        modelFlag: (ev.target as HTMLInputElement).value,
                                      })
                                    }
                                  />
                                </ds-field>
                              </div>

                              <div class="v2n-grid-2">
                                <ds-field label="Arguments de détection (ex. --version)">
                                  <input
                                    type="text"
                                    value={edit.versionArgsText}
                                    placeholder="--version"
                                    onInput={(ev) =>
                                      this.patchPluginEdit(id, {
                                        versionArgsText: (ev.target as HTMLInputElement).value,
                                      })
                                    }
                                  />
                                </ds-field>
                                <ds-field label="Timeout d'exécution (ms)">
                                  <input
                                    type="number"
                                    min={30000}
                                    max={300000}
                                    step={5000}
                                    value={edit.timeoutMs}
                                    onInput={(ev) =>
                                      this.patchPluginEdit(id, {
                                        timeoutMs: Math.max(
                                          30000,
                                          Number((ev.target as HTMLInputElement).value) || 90000,
                                        ),
                                      })
                                    }
                                  />
                                </ds-field>
                              </div>

                              <label class="v2n-checkbox-row">
                                <input
                                  type="checkbox"
                                  checked={edit.passViaStdin}
                                  onChange={(ev) =>
                                    this.patchPluginEdit(id, {
                                      passViaStdin: (ev.target as HTMLInputElement).checked,
                                    })
                                  }
                                />
                                <span>
                                  Transmettre le prompt sur l'entrée standard (stdin) — recommandé
                                  pour les notes longues
                                </span>
                              </label>
                            </div>
                          )}
                        </div>
                      )}

                      {diag &&
                        this.renderDiagnosticAlert(`Test CLI — ${plugin.manifest.name}`, diag)}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p class="v2n-muted">
                Aucun plugin installé pour le moment. Installe l'un des plugins CLI du catalogue
                ci-dessous pour utiliser Antigravity, Gemini, Claude, Claude Code ou OpenCode sans
                passer par une API HTTP.
              </p>
            )}
          </div>
        </ds-block>

        <ds-block section class="v2n-card" label="Catalogue de plugins">
          <div class="v2n-stack">
            <ds-title block>
              <h2>Catalogue disponible ({catalog.length})</h2>
            </ds-title>
            {this.pluginsLoading && !overview ? (
              <ds-loader label="Chargement du catalogue…" show-label></ds-loader>
            ) : catalog.length > 0 ? (
              <div class="v2n-stack">
                {catalog.map((entry) => {
                  const busy = this.pluginBusyId === entry.id;
                  return (
                    <div class="v2n-subform" key={entry.id}>
                      <div class="v2n-list-header">
                        <div class="v2n-actions-row">
                          <ds-badge type="info">
                            {entry.category === 'llm_cli' ? 'CLI' : entry.category}
                          </ds-badge>
                          <strong>{entry.name}</strong>
                          <span class="v2n-muted">v{entry.version}</span>
                          {entry.default_binary && <code>{entry.default_binary}</code>}
                          {entry.installed && <ds-badge type="success">Installé</ds-badge>}
                        </div>
                        <div class="v2n-actions-row">
                          {entry.installed &&
                            entry.installed_version &&
                            entry.installed_version !== entry.version && (
                              <ds-trigger
                                target="#v2n-settings"
                                action={`installPluginById:${JSON.stringify([entry.id])}`}
                                type="button"
                                mods="xs,stl-2"
                                disabled={busy}
                              >
                                <ds-icon type="arrows-cw"></ds-icon>
                                <span>
                                  {busy ? 'Mise à jour…' : `Mettre à jour (v${entry.version})`}
                                </span>
                              </ds-trigger>
                            )}
                          {entry.installed ? (
                            <ds-trigger
                              target="#v2n-settings"
                              action={`uninstallPluginById:${JSON.stringify([entry.id])}`}
                              type="button"
                              mods="xs,stl-1,danger"
                              disabled={busy}
                            >
                              <ds-icon type="trash"></ds-icon>
                              <span>{busy ? 'Suppression…' : 'Désinstaller'}</span>
                            </ds-trigger>
                          ) : (
                            <ds-trigger
                              target="#v2n-settings"
                              action={`installPluginById:${JSON.stringify([entry.id])}`}
                              type="button"
                              mods="xs,stl-1"
                              disabled={busy}
                            >
                              <ds-icon type="down"></ds-icon>
                              <span>{busy ? 'Installation…' : 'Télécharger & installer'}</span>
                            </ds-trigger>
                          )}
                        </div>
                      </div>
                      <p class="v2n-muted">{entry.description}</p>
                      {entry.install_hint && (
                        <p class="v2n-muted">
                          Prérequis : <code>{entry.install_hint}</code>
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p class="v2n-muted">Aucun plugin disponible dans le catalogue.</p>
            )}
          </div>
        </ds-block>
      </div>
    );
  }

  private renderThemeCard() {
    const currentTheme = this.shared.theme;
    const currentFamily = getThemeFamily(currentTheme);
    const currentVariant = getThemeVariant(currentTheme);
    const activeFamilyObj =
      THEME_FAMILIES.find((f) => f.family === currentFamily) ?? THEME_FAMILIES[0];

    return (
      <ds-block section class="v2n-card" label="Thème et apparence">
        <div class="v2n-stack">
          <div class="v2n-list-header">
            <div>
              <ds-title block>
                <h2>Thème &amp; déclinaison de couleurs</h2>
              </ds-title>
              <p class="v2n-muted">
                Choisis d'abord un thème visuel, puis sa déclinaison de couleurs (clair ou sombre).
              </p>
            </div>
            <ds-badge type="info">
              Actif : {THEME_OPTIONS.find((t) => t.id === currentTheme)?.label ?? currentTheme}
            </ds-badge>
          </div>

          <div class="v2n-stack">
            <ds-title block sub>
              <h3>1. Thème</h3>
            </ds-title>
            <div class="v2n-theme-grid" role="radiogroup" aria-label="Choisir un thème">
              {THEME_FAMILIES.map((fam) => {
                const active = currentFamily === fam.family;
                return (
                  <ds-trigger
                    key={fam.family}
                    target="#v2n-app"
                    action={`setThemeFamily:${JSON.stringify([fam.family])}`}
                    type="control"
                    class={{ 'v2n-theme-card': true, 'is-active': active }}
                    aria-pressed={String(active)}
                  >
                    <div class="v2n-theme-card__head">
                      <strong>{fam.label}</strong>
                      <div class="v2n-theme-swatches" aria-hidden="true">
                        {fam.variants.map((v) => (
                          <span
                            key={v.themeId}
                            class="v2n-theme-swatch"
                            style={{ backgroundColor: v.swatches[0] }}
                          ></span>
                        ))}
                      </div>
                    </div>
                    <span class="v2n-muted">{fam.description}</span>
                    {active && <ds-badge type="success">Sélectionné</ds-badge>}
                  </ds-trigger>
                );
              })}
            </div>
          </div>

          <div class="v2n-stack">
            <ds-title block sub>
              <h3>2. Déclinaison de couleurs ({activeFamilyObj.label})</h3>
            </ds-title>
            <div class="v2n-theme-grid" role="radiogroup" aria-label="Choisir une déclinaison de couleurs">
              {activeFamilyObj.variants.map((v) => {
                const active = currentVariant === v.variant;
                return (
                  <ds-trigger
                    key={v.themeId}
                    target="#v2n-app"
                    action={`setThemeVariant:${JSON.stringify([v.variant])}`}
                    type="control"
                    class={{ 'v2n-theme-card': true, 'is-active': active }}
                    aria-pressed={String(active)}
                  >
                    <div class="v2n-theme-card__head">
                      <strong>{v.label}</strong>
                      <div class="v2n-theme-swatches" aria-hidden="true">
                        {v.swatches.map((hex) => (
                          <span
                            class="v2n-theme-swatch"
                            style={{ backgroundColor: hex }}
                          ></span>
                        ))}
                      </div>
                    </div>
                    <span class="v2n-muted">{v.description}</span>
                    {active && <ds-badge type="success">Sélectionné</ds-badge>}
                  </ds-trigger>
                );
              })}
            </div>
          </div>
        </div>
      </ds-block>
    );
  }

  private renderUsageSummary() {
    const usage = this.shared.llmUsage ?? {
      total_requests: 0,
      total_prompt_tokens: 0,
      total_completion_tokens: 0,
      total_tokens: 0,
      total_failovers: 0,
      total_rate_limits: 0,
      by_model: [],
      updated_at: null,
    };
    const maxTokens = usage.by_model.reduce((acc, m) => Math.max(acc, m.total_tokens), 0);
    const maxReqs = usage.by_model.reduce((acc, m) => Math.max(acc, m.requests), 0);

    return (
      <ds-block section class="v2n-card" label="Consommation des LLM">
        <div class="v2n-stack">
          <div class="v2n-list-header">
            <div class="v2n-usage-compact">
              <strong>Consommation IA</strong>
              <span class="v2n-usage-compact__item v2n-muted">
                Requêtes<strong>{formatNumber(usage.total_requests)}</strong>
              </span>
              <span class="v2n-usage-compact__item v2n-muted">
                Tokens<strong>{formatNumber(usage.total_tokens)}</strong>
              </span>
              <span class="v2n-usage-compact__item v2n-muted">
                Bascules<strong>{formatNumber(usage.total_failovers)}</strong>
              </span>
              <span class="v2n-usage-compact__item v2n-muted">
                429<strong>{formatNumber(usage.total_rate_limits)}</strong>
              </span>
            </div>
            <div class="v2n-actions-row">
              <ds-trigger target="#v2n-app" action="refreshUsage" type="button" mods="xs,stl-3" label="Actualiser">
                <ds-icon type="arrows-cw"></ds-icon>
              </ds-trigger>
              <ds-trigger target="#v2n-settings" action="toggleUsageDetail" type="button" mods="xs,stl-2">
                <ds-icon type={this.usageDetailed ? 'up' : 'down'}></ds-icon>
                <span>{this.usageDetailed ? 'Mode compact' : 'Mode détaillé'}</span>
              </ds-trigger>
            </div>
          </div>

          {this.usageDetailed && (
            <div class="v2n-stack">
              <div class="v2n-kpi-grid">
                <div class="v2n-kpi-tile">
                  <span class="v2n-muted">Tokens (in / out)</span>
                  <strong>
                    {formatNumber(usage.total_prompt_tokens)} / {formatNumber(usage.total_completion_tokens)}
                  </strong>
                </div>
                <div class="v2n-kpi-tile">
                  <span class="v2n-muted">Dernière mise à jour</span>
                  <strong>{formatDate(usage.updated_at)}</strong>
                </div>
              </div>
              {usage.by_model.length > 0 ? (
                usage.by_model.map((m) => {
                  const pct =
                    maxTokens > 0
                      ? Math.max(4, Math.round((m.total_tokens / maxTokens) * 100))
                      : maxReqs > 0
                        ? Math.max(4, Math.round((m.requests / maxReqs) * 100))
                        : 0;
                  return (
                    <div class="v2n-usage-row" key={`${m.endpoint}:${m.model}`}>
                      <div class="v2n-usage-row__head">
                        <strong>{m.model}</strong>
                        <div class="v2n-meta-row">
                          {m.rate_limit_errors > 0 && <ds-badge type="error">429 ×{m.rate_limit_errors}</ds-badge>}
                        </div>
                      </div>
                      <div class="v2n-usage-bar" aria-hidden="true">
                        <div class="v2n-usage-bar__fill" style={{ width: `${pct}%` }}></div>
                      </div>
                      <div class="v2n-usage-row__meta v2n-muted">
                        <span>
                          {formatNumber(m.requests)} req • {formatNumber(m.total_tokens)} tokens (
                          {formatNumber(m.prompt_tokens)} in / {formatNumber(m.completion_tokens)} out)
                          {m.audio_bytes > 0 ? ` • ${(m.audio_bytes / 1024).toFixed(1)} Ko audio` : ''}
                        </span>
                        <span>Dernier appel : {formatDate(m.last_used_at)}</span>
                      </div>
                    </div>
                  );
                })
              ) : (
                <p class="v2n-muted">Aucune consommation enregistrée pour le moment.</p>
              )}
              <div class="v2n-actions-row">
                <ds-trigger
                  target="#v2n-settings"
                  action="resetUsage"
                  type="button"
                  mods="sm,stl-3"
                  disabled={usage.total_requests === 0 && usage.by_model.length === 0}
                >
                  <ds-icon type="trash"></ds-icon>
                  <span>Réinitialiser</span>
                </ds-trigger>
              </div>
            </div>
          )}
        </div>
      </ds-block>
    );
  }

  private renderStorageSourceCard(id: string, kind: StorageKind, truth: string) {
    const cfg = this.draft as AppConfig;
    const isTruth = truth === id;
    const result = this.storageResults[id];
    const busy = this.busyStorageId === id;
    const target = cfg.sync.backup_targets.find((t) => t.id === id);
    const gitRemote = cfg.sync.git_remote;
    const desktop = isDesktopPlatform();

    return (
      <div class="v2n-subform v2n-source-card" key={id}>
        <div class="v2n-list-header">
          <div class="v2n-actions-row">
            <ds-badge type="info">{STORAGE_LABELS[kind]}</ds-badge>
            <strong>{id === 'git' ? 'Dépôt Git distant' : target?.name}</strong>
            {isTruth && <ds-badge type="success">Source de vérité</ds-badge>}
          </div>
          <div class="v2n-actions-row">
            <ds-trigger
              target="#v2n-settings"
              action={`testStorageSourceById:${JSON.stringify([id])}`}
              type="button"
              mods="xs,stl-3"
              disabled={busy}
            >
              <ds-icon type="ok-circle"></ds-icon>
              <span>Tester</span>
            </ds-trigger>
            <ds-trigger
              target="#v2n-settings"
              action={`syncStorageSource:${JSON.stringify([id])}`}
              type="button"
              mods="xs,stl-2"
              disabled={busy}
            >
              <ds-icon type="arrows-cw"></ds-icon>
              <span>{busy ? 'En cours…' : 'Synchroniser'}</span>
            </ds-trigger>
            <ds-trigger
              target="#v2n-settings"
              action={`downloadStorageSource:${JSON.stringify([id])}`}
              type="button"
              mods="xs,stl-2"
              disabled={busy}
            >
              <ds-icon type="down"></ds-icon>
              <span>Télécharger</span>
            </ds-trigger>
            <ds-trigger
              target="#v2n-settings"
              action={`setTruthSource:${JSON.stringify([id])}`}
              type="button"
              mods="xs,stl-3"
              disabled={isTruth}
            >
              <ds-icon type="star"></ds-icon>
              <span>{isTruth ? 'Vérité' : 'Définir comme vérité'}</span>
            </ds-trigger>
            <ds-trigger
              target="#v2n-settings"
              action={`removeStorageSource:${JSON.stringify([id])}`}
              type="button"
              mods="xs,stl-1,danger"
              label="Retirer"
            >
              <ds-icon type="trash"></ds-icon>
            </ds-trigger>
          </div>
        </div>

        {kind === 'git' && gitRemote && (
          <div class="v2n-stack">
            <ds-field label="URL du dépôt Git distant (HTTPS ou SSH)">
              <input
                type="text"
                value={gitRemote.remote_url}
                placeholder="https://github.com/utilisateur/mes-notes.git"
                onInput={(ev) => {
                  const v = (ev.target as HTMLInputElement).value;
                  this.patchDraft((c) => {
                    if (c.sync.git_remote) c.sync.git_remote.remote_url = v;
                  });
                }}
              />
            </ds-field>
            <div class="v2n-grid-2">
              <ds-field label="Branche distante">
                <input
                  type="text"
                  value={gitRemote.branch}
                  placeholder="main"
                  onInput={(ev) => {
                    const v = (ev.target as HTMLInputElement).value;
                    this.patchDraft((c) => {
                      if (c.sync.git_remote) c.sync.git_remote.branch = v || 'main';
                    });
                  }}
                />
              </ds-field>
              <ds-field label="Token d'accès HTTPS (PAT)">
                <input
                  type="password"
                  value={gitRemote.auth_token ?? ''}
                  autocomplete="off"
                  placeholder="ghp_... (optionnel si dépôt public ou SSH)"
                  onInput={(ev) => {
                    const v = (ev.target as HTMLInputElement).value;
                    this.patchDraft((c) => {
                      if (c.sync.git_remote) c.sync.git_remote.auth_token = v || null;
                    });
                  }}
                />
              </ds-field>
            </div>
            <label class="v2n-checkbox-row">
              <input
                type="checkbox"
                checked={gitRemote.auto_push}
                onChange={(ev) => {
                  const v = (ev.target as HTMLInputElement).checked;
                  this.patchDraft((c) => {
                    if (c.sync.git_remote) c.sync.git_remote.auto_push = v;
                  });
                }}
              />
              <span>Pousser automatiquement lors des synchronisations</span>
            </label>
          </div>
        )}

        {target && (
          <div class="v2n-stack">
            <div class="v2n-grid-2">
              <ds-field label="Nom de la source">
                <input
                  type="text"
                  value={target.name}
                  onInput={(ev) => this.patchTarget(id, { name: (ev.target as HTMLInputElement).value })}
                />
              </ds-field>
              <label class="v2n-checkbox-row">
                <input
                  type="checkbox"
                  checked={target.enabled}
                  onChange={(ev) => this.patchTarget(id, { enabled: (ev.target as HTMLInputElement).checked })}
                />
                <span>Source activée</span>
              </label>
            </div>

            {kind === 'ftp_backup' && (
              <div class="v2n-stack">
                <div class="v2n-grid-2">
                  <ds-field label="Hôte:Port FTP">
                    <input
                      type="text"
                      value={target.endpoint}
                      placeholder="192.168.1.50:21"
                      onInput={(ev) => this.patchTarget(id, { endpoint: (ev.target as HTMLInputElement).value })}
                    />
                  </ds-field>
                  <ds-field label="Répertoire distant">
                    <input
                      type="text"
                      value={target.remote_dir}
                      onInput={(ev) => this.patchTarget(id, { remote_dir: (ev.target as HTMLInputElement).value })}
                    />
                  </ds-field>
                </div>
                <div class="v2n-grid-2">
                  <ds-field label="Utilisateur FTP">
                    <input
                      type="text"
                      value={target.username ?? ''}
                      onInput={(ev) =>
                        this.patchTarget(id, { username: (ev.target as HTMLInputElement).value || null })
                      }
                    />
                  </ds-field>
                  <ds-field label="Mot de passe FTP">
                    <input
                      type="password"
                      value={target.secret ?? ''}
                      autocomplete="off"
                      onInput={(ev) => this.patchTarget(id, { secret: (ev.target as HTMLInputElement).value || null })}
                    />
                  </ds-field>
                </div>
              </div>
            )}

            {kind === 'google_drive_backup' && (
              <div class="v2n-grid-2">
                <ds-field label="ID du dossier Google Drive">
                  <input
                    type="text"
                    value={target.endpoint}
                    placeholder="1A2b3C..."
                    onInput={(ev) => this.patchTarget(id, { endpoint: (ev.target as HTMLInputElement).value })}
                  />
                </ds-field>
                <ds-field label="Jeton OAuth2 Drive">
                  <input
                    type="password"
                    value={target.secret ?? ''}
                    autocomplete="off"
                    onInput={(ev) => this.patchTarget(id, { secret: (ev.target as HTMLInputElement).value || null })}
                  />
                </ds-field>
              </div>
            )}

            {kind === 'obsidian_vault' && (
              <div class="v2n-path-row">
                <ds-field label="Dossier du vault Obsidian">
                  <input
                    type="text"
                    value={target.endpoint}
                    placeholder="/chemin/vers/MonVaultObsidian"
                    onInput={(ev) => this.patchTarget(id, { endpoint: (ev.target as HTMLInputElement).value })}
                  />
                </ds-field>
                {desktop && (
                  <div class="v2n-actions-row">
                    <ds-trigger
                      target="#v2n-settings"
                      action={`pickStorageFolder:${JSON.stringify([id])}`}
                      type="button"
                      mods="sm,stl-2"
                    >
                      <ds-icon type="folder"></ds-icon>
                      <span>Parcourir…</span>
                    </ds-trigger>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {result && (
          <ds-alert
            key={`res-${id}-${result.text}`}
            dismissible
            type={result.ok ? 'success' : 'error'}
            heading={result.ok ? 'OK' : 'Échec'}
            onAlertDismissed={() => {
              const next = { ...this.storageResults };
              delete next[id];
              this.storageResults = next;
            }}
          >
            {result.text}
          </ds-alert>
        )}
      </div>
    );
  }

  private renderStorageTab() {
    const cfg = this.draft as AppConfig;
    const desktop = isDesktopPlatform();
    const truth = cfg.sync.source_of_truth ?? 'local';
    const gitRemote = cfg.sync.git_remote;
    const optional: Array<{ id: string; kind: StorageKind }> = [];
    if (gitRemote) optional.push({ id: 'git', kind: 'git' });
    cfg.sync.backup_targets.forEach((t) => optional.push({ id: t.id, kind: t.kind as StorageKind }));
    const kindsAvailable: StorageKind[] = ['git', 'ftp_backup', 'google_drive_backup', 'obsidian_vault'];

    return (
      <div class="v2n-stack">
        <ds-block section class="v2n-card" label="Stockage local">
          <div class="v2n-stack">
            <div class="v2n-list-header">
              <div>
                <ds-title block>
                  <h2>Stockage local</h2>
                </ds-title>
                <p class="v2n-muted">
                  Obligatoire. Tes notes Markdown et enregistrements sont versionnés en Git dans ce dossier.
                </p>
              </div>
              <div class="v2n-actions-row">
                {truth === 'local' ? (
                  <ds-badge type="success">Source de vérité</ds-badge>
                ) : (
                  <ds-trigger target="#v2n-settings" action={`setTruthSource:${JSON.stringify(['local'])}`} type="button" mods="xs,stl-3">
                    <ds-icon type="star"></ds-icon>
                    <span>Définir comme vérité</span>
                  </ds-trigger>
                )}
              </div>
            </div>

            <div class="v2n-path-row">
              <ds-field label="Dossier local (vault)">
                <input
                  type="text"
                  value={cfg.vault_path}
                  onInput={(ev) => this.patchDraft((c) => (c.vault_path = (ev.target as HTMLInputElement).value))}
                />
              </ds-field>
              {desktop && (
                <div class="v2n-actions-row">
                  <ds-trigger target="#v2n-settings" action="pickFolder" type="button" mods="sm,stl-2">
                    <ds-icon type="folder"></ds-icon>
                    <span>Parcourir…</span>
                  </ds-trigger>
                  <ds-trigger target="#v2n-settings" action="openVault" type="button" mods="sm,stl-3">
                    <ds-icon type="folder-open"></ds-icon>
                    <span>Ouvrir</span>
                  </ds-trigger>
                </div>
              )}
            </div>

            <div class="v2n-grid-2">
              <ds-field label="Auteur Git (nom)">
                <input
                  type="text"
                  value={cfg.git_author.name}
                  onInput={(ev) => this.patchDraft((c) => (c.git_author.name = (ev.target as HTMLInputElement).value))}
                />
              </ds-field>
              <ds-field label="Auteur Git (email)">
                <input
                  type="email"
                  value={cfg.git_author.email}
                  onInput={(ev) => this.patchDraft((c) => (c.git_author.email = (ev.target as HTMLInputElement).value))}
                />
              </ds-field>
            </div>
          </div>
        </ds-block>

        <ds-block section class="v2n-card" label="Sources de stockage optionnelles">
          <div class="v2n-stack">
            <div class="v2n-list-header">
              <div>
                <ds-title block>
                  <h2>Sources de stockage optionnelles ({optional.length})</h2>
                </ds-title>
                <p class="v2n-muted">
                  Aucune par défaut : ajoute-les une par une. La source de vérité sert de référence pour aligner toutes
                  les autres.
                </p>
              </div>
              <div class="v2n-actions-row">
                <ds-trigger
                  target="#v2n-settings"
                  action="syncVault"
                  type="button"
                  mods="sm,stl-2"
                  disabled={this.syncing || optional.length === 0}
                >
                  <ds-icon type="upload-cloud"></ds-icon>
                  <span>{this.syncing ? 'Synchronisation…' : 'Tout synchroniser'}</span>
                </ds-trigger>
                <ds-trigger
                  target="#v2n-settings"
                  action="syncToTruth"
                  type="button"
                  mods="sm,stl-1"
                  disabled={this.syncing || optional.length === 0}
                >
                  <ds-icon type="star"></ds-icon>
                  <span>Synchroniser sur « {this.storageSourceName(truth)} »</span>
                </ds-trigger>
              </div>
            </div>

            <div class="v2n-grid-2">
              <ds-field label="Type de source à ajouter">
                <select
                  onChange={(ev) => (this.newStorageKind = (ev.target as HTMLSelectElement).value as StorageKind | '')}
                >
                  <option value="" selected={this.newStorageKind === ''}>
                    — Choisir —
                  </option>
                  {kindsAvailable
                    .filter((k) => k !== 'git' || !gitRemote)
                    .map((k) => (
                      <option value={k} selected={this.newStorageKind === k}>
                        {STORAGE_LABELS[k]}
                      </option>
                    ))}
                </select>
              </ds-field>
              <ds-field label="Nom (optionnel)">
                <input
                  type="text"
                  value={this.newStorageName}
                  placeholder="Ex. Backup NAS"
                  onInput={(ev) => (this.newStorageName = (ev.target as HTMLInputElement).value)}
                />
              </ds-field>
            </div>
            <div class="v2n-actions-row">
              <ds-trigger target="#v2n-settings" action="addStorageSource" type="button" mods="sm,stl-1">
                <ds-icon type="plus"></ds-icon>
                <span>Ajouter la source</span>
              </ds-trigger>
            </div>

            {optional.length > 0 ? (
              <div class="v2n-stack">{optional.map((o) => this.renderStorageSourceCard(o.id, o.kind, truth))}</div>
            ) : (
              <p class="v2n-muted">Aucune source optionnelle configurée : seul le stockage local est utilisé.</p>
            )}

            {this.lastSyncReport && (
              <ds-alert
                dismissible
                type={this.lastSyncReport.warnings.length > 0 ? 'warning' : 'success'}
                heading="Dernière synchronisation"
                onAlertDismissed={() => {
                  this.lastSyncReport = null;
                }}
              >
                {[
                  this.lastSyncReport.primary
                    ? `Git : ${this.lastSyncReport.primary.pulled_files} reçu(s), ${this.lastSyncReport.primary.pushed_files} envoyé(s), ${this.lastSyncReport.primary.conflicts.length} conflit(s).`
                    : 'Aucun dépôt Git distant.',
                  ...this.lastSyncReport.backups.map(
                    (b) => `${b.backend} : ${b.pushed_files} envoyé(s), ${b.pulled_files} reçu(s).`,
                  ),
                  ...this.lastSyncReport.warnings,
                ].join(' ')}
              </ds-alert>
            )}
          </div>
        </ds-block>
      </div>
    );
  }

  private renderSourcesTab() {
    const cfg = this.draft as AppConfig;
    const externals = cfg.llm.external_sources ?? [];
    return (
      <div class="v2n-stack">
        {this.renderUsageSummary()}

        <ds-block section class="v2n-card" label="Sources IA">
          <div class="v2n-stack">
            <ds-title block>
              <h2>Sources IA ({externals.length})</h2>
            </ds-title>
            <p class="v2n-muted">
              Aucune source par défaut. Les sources sont utilisées dans l'ordre ci-dessous : si l'une échoue, la
              suivante prend le relais jusqu'à épuisement. Tu peux aussi ajouter des fournisseurs CLI sans API HTTP
              (Antigravity, Gemini, Claude, Claude Code, OpenCode) via l'onglet <strong>Plugins</strong>.
            </p>

            <div class="v2n-grid-2">
              <ds-field label="Nom de la source">
                <input
                  type="text"
                  value={this.newSourceName}
                  placeholder="Ex. Mon FreeLLMAPI"
                  onInput={(ev) => (this.newSourceName = (ev.target as HTMLInputElement).value)}
                />
              </ds-field>
              <ds-field label="Preset (optionnel)">
                <select onChange={(ev) => (this.newSourcePreset = (ev.target as HTMLSelectElement).value)}>
                  <option value="" selected={this.newSourcePreset === ''}>
                    — Aucun preset (personnalisée) —
                  </option>
                  {PRESETS.filter((p) => p.key !== 'custom').map((p) => (
                    <option value={p.key} selected={this.newSourcePreset === p.key}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </ds-field>
            </div>
            <div class="v2n-actions-row">
              <ds-trigger target="#v2n-settings" action="addLlmSourceFromForm" type="button" mods="sm,stl-1">
                <ds-icon type="plus"></ds-icon>
                <span>Ajouter la source</span>
              </ds-trigger>
              <ds-trigger
                target="#v2n-settings"
                action="probeAll"
                type="button"
                mods="sm,stl-2"
                disabled={this.probing || externals.length === 0}
              >
                <ds-icon type="arrows-cw"></ds-icon>
                <span>{this.probing ? 'Test en cours…' : 'Tester toutes les sources'}</span>
              </ds-trigger>
              <ds-trigger target="#v2n-settings" action="openPluginsTab" type="button" mods="sm,stl-3">
                <ds-icon type="cog"></ds-icon>
                <span>Ajouter un plugin CLI…</span>
              </ds-trigger>
            </div>

                  {externals.length > 0 ? (
                    <div class="v2n-stack">
                      {externals.map((src, idx) => {
                        const isCli = src.kind === 'cli_plugin';
                        const diag =
                          this.singleProbes[src.id] ??
                          this.probeReport?.externals.find((e) => e.id === src.id)?.diagnostic;
                        return (
                          <div class="v2n-subform" key={src.id}>
                            <div class="v2n-list-header">
                              <div class="v2n-actions-row">
                                <ds-badge type="info">#{idx + 1}</ds-badge>
                                {isCli && <ds-badge type="success">CLI Plugin</ds-badge>}
                                <label class="v2n-checkbox-row">
                                  <input
                                    type="checkbox"
                                    checked={src.enabled}
                                    onChange={(ev) =>
                                      this.patchDraft((c) => {
                                        const target = c.llm.external_sources?.find(
                                          (x) => x.id === src.id,
                                        );
                                        if (target) {
                                          target.enabled = (ev.target as HTMLInputElement).checked;
                                        }
                                      })
                                    }
                                  />
                                  <strong>{src.name || 'Source externe'}</strong>
                                </label>
                              </div>
                              <div class="v2n-actions-row">
                                <ds-trigger
                                  target="#v2n-settings"
                                  action={`probeSingleById:${JSON.stringify([src.id])}`}
                                  type="button"
                                  mods="xs,stl-2"
                                  disabled={this.probingSourceId === src.id}
                                >
                                  <ds-icon type="arrows-cw"></ds-icon>
                                  <span>
                                    {this.probingSourceId === src.id ? 'Test…' : 'Tester'}
                                  </span>
                                </ds-trigger>
                                <ds-trigger
                                  target="#v2n-settings"
                                  action={`moveExternalById:${JSON.stringify([src.id, -1])}`}
                                  type="button"
                                  mods="xs,stl-3"
                                  disabled={idx === 0}
                                  label="Monter"
                                >
                                  <ds-icon type="up"></ds-icon>
                                </ds-trigger>
                                <ds-trigger
                                  target="#v2n-settings"
                                  action={`moveExternalById:${JSON.stringify([src.id, 1])}`}
                                  type="button"
                                  mods="xs,stl-3"
                                  disabled={idx === externals.length - 1}
                                  label="Descendre"
                                >
                                  <ds-icon type="down"></ds-icon>
                                </ds-trigger>
                                <ds-trigger
                                  target="#v2n-settings"
                                  action={`removeExternalById:${JSON.stringify([src.id])}`}
                                  type="button"
                                  mods="xs,stl-1,danger"
                                  label="Supprimer"
                                >
                                  <ds-icon type="trash"></ds-icon>
                                </ds-trigger>
                              </div>
                            </div>

                            {isCli ? (
                              <div class="v2n-grid-2">
                                <ds-field label="Nom de la source">
                                  <input
                                    type="text"
                                    value={src.name}
                                    onInput={(ev) =>
                                      this.patchDraft((c) => {
                                        const t = c.llm.external_sources?.find(
                                          (x) => x.id === src.id,
                                        );
                                        if (t) t.name = (ev.target as HTMLInputElement).value;
                                      })
                                    }
                                  />
                                </ds-field>
                                <ds-field label="Commande CLI (configurable dans l'onglet Plugins)">
                                  <input
                                    type="text"
                                    readOnly
                                    value={`${src.cli_binary || '?'} ${formatArgsLine(src.cli_args ?? [])}`.trim()}
                                  />
                                </ds-field>
                              </div>
                            ) : (
                              <div class="v2n-grid-2">
                                <ds-field label="Nom de la source">
                                  <input
                                    type="text"
                                    value={src.name}
                                    onInput={(ev) =>
                                      this.patchDraft((c) => {
                                        const t = c.llm.external_sources?.find(
                                          (x) => x.id === src.id,
                                        );
                                        if (t) t.name = (ev.target as HTMLInputElement).value;
                                      })
                                    }
                                  />
                                </ds-field>
                                <ds-field label="URL API (/v1)">
                                  <input
                                    type="url"
                                    value={src.base_url}
                                    onInput={(ev) =>
                                      this.patchDraft((c) => {
                                        const t = c.llm.external_sources?.find(
                                          (x) => x.id === src.id,
                                        );
                                        if (t) t.base_url = (ev.target as HTMLInputElement).value;
                                      })
                                    }
                                  />
                                </ds-field>
                              </div>
                            )}

                            <div class="v2n-grid-2">
                              {isCli ? (
                                <div class="v2n-actions-row">
                                  <ds-trigger
                                    target="#v2n-settings"
                                    action="openPluginsTab"
                                    type="button"
                                    mods="sm,stl-3"
                                  >
                                    <ds-icon type="cog"></ds-icon>
                                    <span>Configurer le binaire CLI dans Plugins</span>
                                  </ds-trigger>
                                </div>
                              ) : (
                                <ds-field label="Clé API">
                                  <input
                                    type="password"
                                    value={src.api_key}
                                    autocomplete="off"
                                    placeholder="sk-... / gsk_..."
                                    onInput={(ev) =>
                                      this.patchDraft((c) => {
                                        const t = c.llm.external_sources?.find(
                                          (x) => x.id === src.id,
                                        );
                                        if (t) t.api_key = (ev.target as HTMLInputElement).value;
                                      })
                                    }
                                  />
                                </ds-field>
                              )}
                              <ds-field label="Modèle forcé / mode (optionnel)">
                                <select
                                  onChange={(ev) => {
                                    const val = (ev.target as HTMLSelectElement).value;
                                    this.patchDraft((c) => {
                                      const t = c.llm.external_sources?.find(
                                        (x) => x.id === src.id,
                                      );
                                      if (t) t.model_override = val || null;
                                    });
                                  }}
                                >
                                  <option value="" selected={!src.model_override}>
                                    — Automatique (stratégie globale) —
                                  </option>
                                  {this.getModelsForSource(src).map((m) => (
                                    <option key={m} value={m} selected={src.model_override === m}>
                                      {m}
                                    </option>
                                  ))}
                                  {src.model_override &&
                                    !this.getModelsForSource(src).includes(src.model_override) && (
                                      <option value={src.model_override} selected>
                                        {src.model_override}
                                      </option>
                                    )}
                                </select>
                              </ds-field>
                            </div>

                            <div class="v2n-grid-2">
                              <ds-field label="Saisie libre du modèle (si hors liste)">
                                <input
                                  type="text"
                                  value={src.model_override ?? ''}
                                  placeholder="Ex. auto, auto:smart, gemini-2.5-flash…"
                                  onInput={(ev) =>
                                    this.patchDraft((c) => {
                                      const t = c.llm.external_sources?.find(
                                        (x) => x.id === src.id,
                                      );
                                      if (t) {
                                        t.model_override =
                                          (ev.target as HTMLInputElement).value.trim() || null;
                                      }
                                    })
                                  }
                                />
                              </ds-field>
                              <ds-field label="Timeout (ms)">
                                <input
                                  type="number"
                                  min={1000}
                                  max={120000}
                                  step={500}
                                  value={src.timeout_ms}
                                  onInput={(ev) =>
                                    this.patchDraft((c) => {
                                      const t = c.llm.external_sources?.find(
                                        (x) => x.id === src.id,
                                      );
                                      if (t) {
                                        t.timeout_ms = Math.max(
                                          1000,
                                          Number((ev.target as HTMLInputElement).value) || 8000,
                                        );
                                      }
                                    })
                                  }
                                />
                              </ds-field>
                            </div>

                            <div class="v2n-stack">
                              <div class="v2n-list-header">
                                <span class="v2n-muted">
                                  <strong>Ordre de préférence des modèles</strong> (optionnel —
                                  clique sur « Tester » pour charger la liste des modèles de la source)
                                </span>
                              </div>
                              <div class="v2n-grid-2">
                                <ds-field label="Ajouter un modèle disponible à la liste ordonnée">
                                  <select
                                    onChange={(ev) => {
                                      const val = (ev.target as HTMLSelectElement).value;
                                      this.modelDraftBySource = {
                                        ...this.modelDraftBySource,
                                        [src.id]: val,
                                      };
                                    }}
                                  >
                                    <option
                                      value=""
                                      selected={!(this.modelDraftBySource[src.id] ?? '')}
                                    >
                                      — Choisir un modèle —
                                    </option>
                                    {this.getModelsForSource(src)
                                      .filter((m) => !(src.preferred_models ?? []).includes(m))
                                      .map((m) => (
                                        <option
                                          key={m}
                                          value={m}
                                          selected={this.modelDraftBySource[src.id] === m}
                                        >
                                          {m}
                                        </option>
                                      ))}
                                  </select>
                                </ds-field>
                                <div class="v2n-actions-row">
                                  <ds-trigger
                                    target="#v2n-settings"
                                    action={`addPreferredModel:${JSON.stringify([src.id])}`}
                                    type="button"
                                    mods="sm,stl-2"
                                  >
                                    <ds-icon type="plus"></ds-icon>
                                    <span>Ajouter à l'ordre</span>
                                  </ds-trigger>
                                </div>
                              </div>
                              {(src.preferred_models ?? []).length > 0 && (
                                <div class="v2n-stack">
                                  {(src.preferred_models ?? []).map((modelId, mIdx, arr) => (
                                    <div class="v2n-model-pref-row" key={`${src.id}-m-${modelId}`}>
                                      <div class="v2n-actions-row">
                                        <ds-badge type="info">#{mIdx + 1}</ds-badge>
                                        <code>{modelId}</code>
                                      </div>
                                      <div class="v2n-actions-row">
                                        <ds-trigger
                                          target="#v2n-settings"
                                          action={`movePreferredModel:${JSON.stringify([src.id, mIdx, -1])}`}
                                          type="button"
                                          mods="xs,stl-3"
                                          disabled={mIdx === 0}
                                          label="Monter le modèle"
                                        >
                                          <ds-icon type="up"></ds-icon>
                                        </ds-trigger>
                                        <ds-trigger
                                          target="#v2n-settings"
                                          action={`movePreferredModel:${JSON.stringify([src.id, mIdx, 1])}`}
                                          type="button"
                                          mods="xs,stl-3"
                                          disabled={mIdx === arr.length - 1}
                                          label="Descendre le modèle"
                                        >
                                          <ds-icon type="down"></ds-icon>
                                        </ds-trigger>
                                        <ds-trigger
                                          target="#v2n-settings"
                                          action={`removePreferredModel:${JSON.stringify([src.id, mIdx])}`}
                                          type="button"
                                          mods="xs,stl-1,danger"
                                          label="Retirer le modèle"
                                        >
                                          <ds-icon type="trash"></ds-icon>
                                        </ds-trigger>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>

                            {diag && this.renderDiagnosticAlert(`Diagnostic — ${src.name}`, diag)}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p class="v2n-muted">
                      Aucune source IA configurée. Nomme-la, choisis un preset puis clique sur « Ajouter la source ».
                    </p>
                  )}

            {this.probeReport && externals.length > 0 && (
              <div class="v2n-stack">
                {this.probeReport.externals.map((ext) =>
                  this.renderDiagnosticAlert(`Source : ${ext.name}`, ext.diagnostic),
                )}
              </div>
            )}
          </div>
        </ds-block>
      </div>
    );
  }

  render() {
    if (!this.draft) {
      return (
        <div class="v2n-stack">
          <ds-block section class="v2n-card" label="Configuration">
            <div class="v2n-stack">
              <ds-title block>
                <h2>Configuration de l'application</h2>
              </ds-title>
              {this.shared.configError ? (
                <ds-alert dismissible type="error" heading="Impossible de charger la configuration">
                  {this.shared.configError}
                </ds-alert>
              ) : (
                <ds-loader label="Chargement des paramètres…" show-label></ds-loader>
              )}
              <div>
                <ds-trigger
                  target="#v2n-app"
                  action="reloadConfig"
                  type="button"
                  mods="sm,stl-1"
                >
                  <ds-icon type="arrows-cw"></ds-icon>
                  <span>Recharger les paramètres</span>
                </ds-trigger>
              </div>
            </div>
          </ds-block>
        </div>
      );
    }

    const cfg = this.draft;
    const desktop = isDesktopPlatform();
    return (
      <form class="v2n-stack" noValidate onSubmit={(ev) => void this.handleSave(ev)}>
        <div class="v2n-settings-header">
          <div>
            <ds-title block>
              <h1 id="v2n-settings-title">Paramètres</h1>
            </ds-title>
            <p class="v2n-muted">
              Organisés par thème : Stockage, Sources IA, Plugins, Apparence &amp; Voix.
            </p>
          </div>
          <div class="v2n-actions-row">
            <ds-trigger
              target="#v2n-settings"
              action="saveSettings"
              type="button"
              mods="sm,stl-1"
              disabled={this.saving}
            >
              <ds-icon type="ok"></ds-icon>
              <span>{this.saving ? 'Enregistrement…' : 'Enregistrer'}</span>
            </ds-trigger>
          </div>
        </div>

        <ds-panel-group
          type="tab"
          class="v2n-settings-tabs"
          labelledby="v2n-settings-title"
        >
          {/* ONGLET 1 : Stockage */}
          <ds-panel
            expanded={this.activeTab === 'storage'}
            onPanelShow={(ev) => this.selectTab('storage', ev)}
          >
            <span slot="title" class="v2n-tab-title">
              <ds-icon type="folder"></ds-icon>
              <span>Stockage</span>
            </span>
            {this.renderStorageTab()}
          </ds-panel>

          {/* ONGLET 2 : Sources IA */}
          <ds-panel
            expanded={this.activeTab === 'sources'}
            onPanelShow={(ev) => this.selectTab('sources', ev)}
          >
            <span slot="title" class="v2n-tab-title">
              <ds-icon type="upload-cloud"></ds-icon>
              <span>Sources ({(cfg.llm.external_sources ?? []).length})</span>
            </span>
            {this.renderSourcesTab()}
          </ds-panel>

          {/* ONGLET 3 : Plugins */}
          <ds-panel
            expanded={this.activeTab === 'plugins'}
            onPanelShow={(ev) => this.selectTab('plugins', ev)}
          >
            <span slot="title" class="v2n-tab-title">
              <ds-icon type="cog"></ds-icon>
              <span>Plugins ({this.pluginsOverview?.installed.length ?? 0})</span>
            </span>
            {this.renderPluginsTab()}
          </ds-panel>

          <ds-panel
            expanded={this.activeTab === 'voice-app'}
            onPanelShow={(ev) => this.selectTab('voice-app', ev)}
          >
            <span slot="title" class="v2n-tab-title">
              <ds-icon type="star"></ds-icon>
              <span>Apparence &amp; Voix</span>
            </span>

            <div class="v2n-stack">
              {this.renderThemeCard()}

              <ds-block section class="v2n-card" label="Voix et langue Whisper">
                <div class="v2n-stack">
                  <ds-title block>
                    <h2>Commandes vocales &amp; langue Whisper</h2>
                  </ds-title>
                  <div class="v2n-grid-2">
                    <ds-field label="Mot de réveil">
                      <input
                        type="text"
                        value={cfg.voice.wake_word}
                        onInput={(ev) =>
                          this.patchDraft(
                            (c) => (c.voice.wake_word = (ev.target as HTMLInputElement).value),
                          )
                        }
                      />
                    </ds-field>
                    <ds-field label="Langue (fr, en…)">
                      <input
                        type="text"
                        value={cfg.voice.language}
                        onInput={(ev) =>
                          this.patchDraft(
                            (c) => (c.voice.language = (ev.target as HTMLInputElement).value),
                          )
                        }
                      />
                    </ds-field>
                  </div>
                  <label class="v2n-checkbox-row">
                    <input
                      type="checkbox"
                      checked={Boolean(cfg.voice.use_llm_transcription)}
                      onChange={(ev) =>
                        this.patchDraft(
                          (c) =>
                            (c.voice.use_llm_transcription = (
                              ev.target as HTMLInputElement
                            ).checked),
                        )
                      }
                    />
                    <span>
                      Utiliser un LLM (Whisper) pour la transcription audio (sinon transcription
                      locale, le LLM ne sert qu'à nettoyer et affiner le texte)
                    </span>
                  </label>
                </div>
              </ds-block>

              {desktop && (
                <ds-block section class="v2n-card" label="Windows et raccourcis Desktop">
                  <div class="v2n-stack">
                    <ds-title block>
                      <h2>Windows &amp; Raccourcis Desktop</h2>
                    </ds-title>
                    <label class="v2n-checkbox-row">
                      <input
                        type="checkbox"
                        checked={cfg.desktop?.minimize_to_tray ?? true}
                        onChange={(ev) =>
                          this.patchDraft((c) => {
                            c.desktop = {
                              minimize_to_tray: (ev.target as HTMLInputElement).checked,
                              dictaphone_shortcut:
                                c.desktop?.dictaphone_shortcut || 'Ctrl+Shift+Space',
                            };
                          })
                        }
                      />
                      <span>
                        Réduire dans la zone de notification (tray) au lieu de quitter à la
                        fermeture
                      </span>
                    </label>
                    <div class="v2n-path-row">
                      <ds-field label="Raccourci déclenchant le dictaphone (clique puis presse ta combinaison)">
                        <input
                          type="text"
                          value={cfg.desktop?.dictaphone_shortcut || 'Ctrl+Shift+Space'}
                          placeholder="Ctrl+Shift+Space"
                          onKeyDown={(ev) => {
                            if (ev.key === 'Tab') return;
                            if (ev.key === 'Backspace' || ev.key === 'Delete') {
                              ev.preventDefault();
                              this.patchDraft((c) => {
                                c.desktop = {
                                  minimize_to_tray: c.desktop?.minimize_to_tray ?? true,
                                  dictaphone_shortcut: '',
                                };
                              });
                              return;
                            }
                            const combo = this.formatCapturedShortcut(ev);
                            if (combo) {
                              ev.preventDefault();
                              this.patchDraft((c) => {
                                c.desktop = {
                                  minimize_to_tray: c.desktop?.minimize_to_tray ?? true,
                                  dictaphone_shortcut: combo,
                                };
                              });
                            }
                          }}
                          onInput={(ev) =>
                            this.patchDraft((c) => {
                              c.desktop = {
                                minimize_to_tray: c.desktop?.minimize_to_tray ?? true,
                                dictaphone_shortcut: (ev.target as HTMLInputElement).value,
                              };
                            })
                          }
                        />
                      </ds-field>
                      <div class="v2n-actions-row">
                        <ds-trigger
                          target="#v2n-settings"
                          action="resetDictaphoneShortcut"
                          type="button"
                          mods="sm,stl-3"
                        >
                          <ds-icon type="arrows-cw"></ds-icon>
                          <span>Défaut</span>
                        </ds-trigger>
                      </div>
                    </div>
                  </div>
                </ds-block>
              )}

              {!desktop && this.shared.nativeVoiceSupported && (
                <ds-block section class="v2n-card" label="Raccourcis et permissions Android">
                  <div class="v2n-stack">
                    <ds-title block>
                      <h2>Raccourcis &amp; Permissions Android</h2>
                    </ds-title>
                    <p class="v2n-muted">
                      Configure voice2Notes comme assistant vocal par défaut (appui long sur le
                      bouton Power), ou utilise la tuile Paramètres Rapides et le widget écran
                      d'accueil.
                    </p>
                    <div class="v2n-actions-row">
                      <ds-trigger
                        target="#v2n-settings"
                        action='openAndroidShortcut:["assistant"]'
                        type="button"
                        mods="sm,stl-2"
                      >
                        <ds-icon type="sliders"></ds-icon>
                        <span>Assistant vocal par défaut</span>
                      </ds-trigger>
                      <ds-trigger
                        target="#v2n-settings"
                        action='openAndroidShortcut:["app_details"]'
                        type="button"
                        mods="sm,stl-3"
                      >
                        <ds-icon type="cog"></ds-icon>
                        <span>Permissions &amp; batterie</span>
                      </ds-trigger>
                    </div>
                  </div>
                </ds-block>
              )}

              <ds-block section class="v2n-card" label="Mises à jour de l'application">
                <div class="v2n-stack">
                  <div class="v2n-list-header">
                    <div>
                      <ds-title block>
                        <h2>Mises à jour (Windows &amp; Android)</h2>
                      </ds-title>
                      <p class="v2n-muted">
                        Version installée :{' '}
                        <strong>v{this.shared.status?.version ?? '0.1.0'}</strong> — mise à jour en
                        place sans réinstaller ni perdre tes notes.
                      </p>
                    </div>
                    <ds-trigger
                      target="#v2n-settings"
                      action="checkForUpdates"
                      type="button"
                      mods="sm,stl-2"
                      disabled={this.checkingUpdate || this.installingUpdate}
                    >
                      <ds-icon type="arrows-cw"></ds-icon>
                      <span>
                        {this.checkingUpdate ? 'Vérification…' : 'Vérifier les mises à jour'}
                      </span>
                    </ds-trigger>
                  </div>

                  {this.updateError && (
                    <ds-alert
                      dismissible
                      type="error"
                      heading="Mise à jour impossible"
                      onAlertDismissed={() => {
                        this.updateError = null;
                      }}
                    >
                      {this.updateError}
                    </ds-alert>
                  )}

                  {this.updateInfo && (
                    <ds-alert
                      dismissible
                      type={this.updateInfo.update_available ? 'success' : 'info'}
                      heading={
                        this.updateInfo.update_available
                          ? `Mise à jour v${this.updateInfo.latest_version} disponible`
                          : `À jour (v${this.updateInfo.current_version})`
                      }
                      onAlertDismissed={() => {
                        this.updateInfo = null;
                      }}
                    >
                      <div class="v2n-stack">
                        {this.updateInfo.release_notes && (
                          <p class="v2n-muted">{this.updateInfo.release_notes}</p>
                        )}
                        {this.updateInfo.update_available && this.updateInfo.asset_url && (
                          <div class="v2n-actions-row">
                            <ds-trigger
                              target="#v2n-settings"
                              action="installUpdateNow"
                              type="button"
                              mods="sm,stl-1"
                              disabled={this.installingUpdate}
                            >
                              <ds-icon type="down"></ds-icon>
                              <span>
                                {this.installingUpdate
                                  ? 'Téléchargement & installation…'
                                  : `Installer v${this.updateInfo.latest_version}${
                                      this.updateInfo.asset_size
                                        ? ` (${(this.updateInfo.asset_size / (1024 * 1024)).toFixed(1)} Mo)`
                                        : ''
                                    }`}
                              </span>
                            </ds-trigger>
                          </div>
                        )}
                      </div>
                    </ds-alert>
                  )}
                </div>
              </ds-block>
            </div>
          </ds-panel>
        </ds-panel-group>

        <div class="v2n-actions-row">
          <ds-trigger
            target="#v2n-settings"
            action="saveSettings"
            type="button"
            mods="sm,stl-1"
            disabled={this.saving}
          >
            <ds-icon type="ok"></ds-icon>
            <span>{this.saving ? 'Enregistrement…' : 'Enregistrer tous les paramètres'}</span>
          </ds-trigger>
        </div>
      </form>
    );
  }
}
