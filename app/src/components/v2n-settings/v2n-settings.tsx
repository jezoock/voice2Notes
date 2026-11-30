import { Component, Method, State, h } from '@stencil/core';
import {
  dockerFreeLlmControl,
  dockerFreeLlmInstall,
  dockerFreeLlmLogs,
  dockerFreeLlmStatus,
  openVaultInExplorer,
  pickVaultFolder,
  probeLlmInstances,
  probeSingleLlmSource,
  resetLlmUsage,
  saveConfig,
  syncNow,
} from '../../services/tauri-bridge';
import {
  THEME_OPTIONS,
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
import { openAndroidShortcutSettings, type AndroidShortcutTarget } from '../../services/voice-native';
import type {
  AppConfig,
  BackupTargetConfig,
  DockerControlAction,
  DockerFreeLlmStatus,
  ExternalLlmSource,
  InstanceDiagnostic,
  LlmProbeReport,
  MultiSyncReport,
} from '../../types';

type SettingsTab = 'git' | 'local-ai' | 'external-ai' | 'usage' | 'voice-app';

interface ExternalSourcePreset {
  key: string;
  label: string;
  name: string;
  base_url: string;
  model_override: string;
}

const DOCKER_DESKTOP_URL = 'https://www.docker.com/products/docker-desktop/';

const PRESETS: ExternalSourcePreset[] = [
  {
    key: 'freellmapi',
    label: '+ FreeLLMAPI distant',
    name: 'FreeLLMAPI Serveur',
    base_url: 'https://freellm.mon-serveur.ts.net/v1',
    model_override: 'auto:smart',
  },
  {
    key: 'groq',
    label: '+ Groq',
    name: 'Groq',
    base_url: 'https://api.groq.com/openai/v1',
    model_override: 'llama-3.3-70b-versatile',
  },
  {
    key: 'openrouter',
    label: '+ OpenRouter',
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    model_override: 'openrouter/free',
  },
  {
    key: 'gemini',
    label: '+ Google Gemini',
    name: 'Google Gemini',
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model_override: 'gemini-2.5-flash',
  },
  {
    key: 'mistral',
    label: '+ Mistral',
    name: 'Mistral',
    base_url: 'https://api.mistral.ai/v1',
    model_override: 'mistral-small-latest',
  },
  {
    key: 'ollama',
    label: '+ Ollama local',
    name: 'Ollama Local',
    base_url: 'http://127.0.0.1:11434/v1',
    model_override: 'llama3.2',
  },
  {
    key: 'custom',
    label: '+ Personnalisée',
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
  @State() activeTab: SettingsTab = 'git';

  @State() probeReport: LlmProbeReport | null = null;
  @State() singleProbes: Record<string, InstanceDiagnostic> = {};
  @State() probingSourceId: string | null = null;
  @State() probing = false;
  @State() saving = false;
  @State() syncing = false;
  @State() lastSyncReport: MultiSyncReport | null = null;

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
        this.draft = structuredClone(s.config);
      }
    });
    if (this.shared.config) {
      this.draft = structuredClone(this.shared.config);
    }
    if (isDesktopPlatform()) {
      void this.refreshDockerStatus(true);
    }
  }

  disconnectedCallback(): void {
    this.unsubscribe?.();
  }

  private selectTab(tab: SettingsTab, ev?: Event): void {
    if (ev && ev.target !== ev.currentTarget) return;
    this.activeTab = tab;
    if (tab === 'local-ai' && isDesktopPlatform() && !this.dockerStatus && !this.dockerLoading) {
      void this.refreshDockerStatus(true);
    }
    if (tab === 'usage') {
      void refreshLlmUsage();
    }
  }

  private patchDraft(mutator: (cfg: AppConfig) => void): void {
    if (!this.draft) return;
    const copy = structuredClone(this.draft);
    mutator(copy);
    this.draft = copy;
  }

  private getBackupTarget(kind: 'ftp_backup' | 'google_drive_backup'): BackupTargetConfig {
    return (
      this.draft?.sync.backup_targets.find((t) => t.kind === kind) ?? {
        kind,
        endpoint: '',
        remote_dir: kind === 'ftp_backup' ? '/voice2notes' : '',
        enabled: false,
        username: null,
        secret: null,
      }
    );
  }

  private patchBackupTarget(
    kind: 'ftp_backup' | 'google_drive_backup',
    patch: Partial<BackupTargetConfig>,
  ): void {
    this.patchDraft((cfg) => {
      const existing = cfg.sync.backup_targets.find((t) => t.kind === kind);
      const next: BackupTargetConfig = {
        ...(existing ?? {
          kind,
          endpoint: '',
          remote_dir: kind === 'ftp_backup' ? '/voice2notes' : '',
          enabled: false,
          username: null,
          secret: null,
        }),
        ...patch,
      };
      const others = cfg.sync.backup_targets.filter((t) => t.kind !== kind);
      if (next.enabled || next.endpoint.trim()) {
        cfg.sync.backup_targets = [...others, next];
      } else {
        cfg.sync.backup_targets = others;
      }
    });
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
      this.activeTab = 'git';
      showToast('Le dossier local du dépôt Git est requis.', 'warning');
      return null;
    }
    if (!this.draft.git_author.name.trim() || !this.draft.git_author.email.trim()) {
      this.activeTab = 'git';
      showToast("Le nom et l'email d'auteur Git sont requis.", 'warning');
      return null;
    }

    this.saving = true;
    try {
      const saved = await saveConfig(this.draft);
      this.draft = structuredClone(saved);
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
        diag.competent_ready
          ? `✓ ${src.name} : connecté (${diag.competent_ready_models.length} modèle(s) prêt(s))`
          : `✗ ${src.name} : ${diag.error ?? 'aucun modèle prêt'}`,
        diag.competent_ready ? 'success' : 'error',
      );
    } catch (err) {
      showToast(`Erreur test ${src.name} : ${String(err)}`, 'error');
    } finally {
      this.probingSourceId = null;
    }
  }

  private addPreset(preset: ExternalSourcePreset): void {
    this.patchDraft((cfg) => {
      const list = [...(cfg.llm.external_sources ?? [])];
      list.push({
        id: `ext-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: preset.name,
        base_url: preset.base_url,
        api_key: '',
        model_override: preset.model_override || null,
        enabled: true,
        timeout_ms: 8000,
      });
      cfg.llm.external_sources = list;
    });
    showToast(`Source « ${preset.name} » ajoutée — renseigne sa clé API puis enregistre`);
  }

  private async removeExternal(src: ExternalLlmSource): Promise<void> {
    const ok = await confirmAction({
      title: `Supprimer la source « ${src.name} » ?`,
      message: 'Cette source sera retirée de la chaîne de secours LLM.',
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
    this.syncing = true;
    try {
      await this.handleSave();
      const report = await syncNow();
      this.lastSyncReport = report;
      notifyVaultMutated();
      showToast('Synchronisation Git terminée', 'success');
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
  async addPresetByKey(presetKey: string): Promise<void> {
    const preset = PRESETS.find((p) => p.key === presetKey);
    if (preset) this.addPreset(preset);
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

  @Method()
  async openAndroidShortcut(target: AndroidShortcutTarget): Promise<void> {
    try {
      await openAndroidShortcutSettings(target);
    } catch (err) {
      showToast(`Impossible d'ouvrir : ${String(err)}`, 'error');
    }
  }

  private renderDiagnosticAlert(label: string, diag: InstanceDiagnostic) {
    const type = diag.competent_ready ? 'success' : diag.reachable ? 'warning' : 'error';
    const text = diag.competent_ready
      ? `OK — ${diag.competent_ready_models.length} modèle(s) prêt(s) : ${diag.competent_ready_models.slice(0, 4).join(', ')}`
      : diag.error
        ? `Échec : ${diag.error}`
        : `Joignable (${diag.total_ready_models} modèle(s)), mais aucun modèle ne correspond aux motifs configurés.`;
    return (
      <ds-alert type={type} heading={label}>
        {text}
      </ds-alert>
    );
  }

  private renderThemeCard() {
    const currentTheme = this.shared.theme;
    return (
      <ds-block section class="v2n-card" label="Thème et apparence">
        <div class="v2n-stack">
          <div class="v2n-list-header">
            <div>
              <ds-title block>
                <h2>Thème visuel de l'application</h2>
              </ds-title>
              <p class="v2n-muted">
                Chaque thème est compilé directement depuis le moteur SCSS <code>dot-stash</code> et
                s'applique instantanément sans rechargement.
              </p>
            </div>
            <ds-badge type="info">
              Actif : {THEME_OPTIONS.find((t) => t.id === currentTheme)?.label ?? currentTheme}
            </ds-badge>
          </div>

          <div class="v2n-theme-grid" role="radiogroup" aria-label="Choisir un thème">
            {THEME_OPTIONS.map((opt) => {
              const active = currentTheme === opt.id;
              return (
                <ds-trigger
                  key={opt.id}
                  target="#v2n-app"
                  action={`setTheme:${JSON.stringify([opt.id])}`}
                  type="control"
                  class={{ 'v2n-theme-card': true, 'is-active': active }}
                  aria-pressed={String(active)}
                >
                  <div class="v2n-theme-card__head">
                    <strong>{opt.label}</strong>
                    <div class="v2n-theme-swatches" aria-hidden="true">
                      {opt.swatches.map((hex) => (
                        <span
                          class="v2n-theme-swatch"
                          style={{ backgroundColor: hex }}
                        ></span>
                      ))}
                    </div>
                  </div>
                  <span class="v2n-muted">{opt.description}</span>
                  {active && <ds-badge type="success">Sélectionné</ds-badge>}
                </ds-trigger>
              );
            })}
          </div>
        </div>
      </ds-block>
    );
  }

  private renderDockerCard() {
    const st = this.dockerStatus;
    const busy = this.dockerBusyAction !== null;

    return (
      <ds-block section class="v2n-card" label="Installation et gestion Docker de FreeLLMAPI">
        <div class="v2n-stack">
          <div class="v2n-list-header">
            <div>
              <ds-title block>
                <h2>FreeLLMAPI dans Docker (installation en 1 clic)</h2>
              </ds-title>
              <p class="v2n-muted">
                Déploie l'image officielle <code>ghcr.io/tashfeenahmed/freellmapi:latest</code> dans
                un conteneur Docker persistant, puis configure automatiquement voice2Notes dessus.
              </p>
            </div>
            <div class="v2n-actions-row">
              {st && (
                <ds-badge
                  type={
                    st.api_healthy
                      ? 'success'
                      : st.container_running
                        ? 'info'
                        : st.docker_running
                          ? 'warning'
                          : 'error'
                  }
                >
                  {st.api_healthy
                    ? 'API Docker prête'
                    : st.container_running
                      ? 'Conteneur démarré'
                      : st.docker_running
                        ? 'Docker prêt'
                        : st.docker_installed
                          ? 'Docker arrêté'
                          : 'Docker absent'}
                </ds-badge>
              )}
              <ds-trigger
                target="#v2n-settings"
                action="refreshDocker"
                type="button"
                mods="sm,stl-3"
                disabled={this.dockerLoading || busy}
              >
                <ds-icon type="arrows-cw"></ds-icon>
                <span>{this.dockerLoading ? 'Vérification…' : 'Vérifier'}</span>
              </ds-trigger>
            </div>
          </div>

          {this.dockerLoading && !st ? (
            <ds-loader label="Détection de Docker Desktop…" show-label></ds-loader>
          ) : st ? (
            <div class="v2n-stack">
              <div class="v2n-docker-status-grid">
                <div class="v2n-docker-tile">
                  <span class="v2n-muted">Docker Engine</span>
                  <strong>
                    {st.docker_running
                      ? 'Actif'
                      : st.docker_installed
                        ? 'Installé (arrêté)'
                        : 'Non installé'}
                  </strong>
                  <small class="v2n-muted">{st.docker_version ?? 'Docker Desktop requis'}</small>
                </div>
                <div class="v2n-docker-tile">
                  <span class="v2n-muted">Conteneur</span>
                  <strong>{st.container_exists ? st.container_status : 'Non installé'}</strong>
                  <small class="v2n-muted">voice2notes-freellmapi</small>
                </div>
                <div class="v2n-docker-tile">
                  <span class="v2n-muted">Santé HTTP (/api/ping)</span>
                  <strong>{st.api_healthy ? 'En ligne ✓' : 'Hors ligne'}</strong>
                  <small class="v2n-muted">{st.api_base_url}</small>
                </div>
              </div>

              {st.error && (
                <ds-alert type="warning" heading="Prérequis Docker">
                  <div class="v2n-stack">
                    <span>{st.error}</span>
                    {!st.docker_installed && (
                      <div class="v2n-actions-row">
                        <ds-trigger
                          target="#v2n-app"
                          action={`openExternal:${JSON.stringify([DOCKER_DESKTOP_URL])}`}
                          type="button"
                          mods="sm,stl-2"
                        >
                          <ds-icon type="upload-cloud"></ds-icon>
                          <span>Télécharger Docker Desktop pour Windows</span>
                        </ds-trigger>
                      </div>
                    )}
                  </div>
                </ds-alert>
              )}

              <div class="v2n-grid-2">
                <ds-field
                  label="Port local FreeLLMAPI"
                  hint="Port exposé sur ce PC (défaut : 3001 → http://127.0.0.1:3001/v1)"
                >
                  <input
                    type="number"
                    min={1024}
                    max={65535}
                    value={this.dockerPort}
                    disabled={busy}
                    onInput={(ev) => {
                      const v = Number((ev.target as HTMLInputElement).value);
                      if (Number.isFinite(v)) this.dockerPort = v;
                    }}
                  />
                </ds-field>
                <div class="v2n-stack">
                  <label class="v2n-checkbox-row">
                    <input
                      type="checkbox"
                      checked={this.dockerAutoConfigure}
                      disabled={busy}
                      onChange={(ev) =>
                        (this.dockerAutoConfigure = (ev.target as HTMLInputElement).checked)
                      }
                    />
                    <span>Configurer automatiquement voice2Notes sur ce conteneur</span>
                  </label>
                  <label class="v2n-checkbox-row">
                    <input
                      type="checkbox"
                      checked={this.dockerExposeLan}
                      disabled={busy}
                      onChange={(ev) =>
                        (this.dockerExposeLan = (ev.target as HTMLInputElement).checked)
                      }
                    />
                    <span>Exposer aussi sur le réseau local (HOST_BIND=0.0.0.0)</span>
                  </label>
                </div>
              </div>

              <div class="v2n-actions-row">
                <ds-trigger
                  target="#v2n-settings"
                  action="dockerInstall"
                  type="button"
                  mods="sm,stl-1"
                  disabled={busy || !st.docker_running || !st.compose_available}
                >
                  <ds-icon type="play"></ds-icon>
                  <span>
                    {this.dockerBusyAction === 'install'
                      ? 'Téléchargement & démarrage…'
                      : st.container_exists
                        ? 'Réinstaller / Appliquer le port'
                        : 'Installer & Démarrer FreeLLMAPI'}
                  </span>
                </ds-trigger>

                {st.container_exists && !st.container_running && (
                  <ds-trigger
                    target="#v2n-settings"
                    action='dockerControl:["start"]'
                    type="button"
                    mods="sm,stl-2"
                    disabled={busy || !st.docker_running}
                  >
                    <ds-icon type="play"></ds-icon>
                    <span>{this.dockerBusyAction === 'start' ? 'Démarrage…' : 'Démarrer'}</span>
                  </ds-trigger>
                )}

                {st.container_running && (
                  <ds-trigger
                    target="#v2n-settings"
                    action='dockerControl:["restart"]'
                    type="button"
                    mods="sm,stl-2"
                    disabled={busy || !st.docker_running}
                  >
                    <ds-icon type="arrows-cw"></ds-icon>
                    <span>
                      {this.dockerBusyAction === 'restart' ? 'Redémarrage…' : 'Redémarrer'}
                    </span>
                  </ds-trigger>
                )}

                {st.container_running && (
                  <ds-trigger
                    target="#v2n-settings"
                    action='dockerControl:["stop"]'
                    type="button"
                    mods="sm,stl-3"
                    disabled={busy || !st.docker_running}
                  >
                    <ds-icon type="stop"></ds-icon>
                    <span>{this.dockerBusyAction === 'stop' ? 'Arrêt…' : 'Arrêter'}</span>
                  </ds-trigger>
                )}

                {st.compose_exists && (
                  <ds-trigger
                    target="#v2n-settings"
                    action='dockerControl:["update"]'
                    type="button"
                    mods="sm,stl-2"
                    disabled={busy || !st.docker_running}
                  >
                    <ds-icon type="upload-cloud"></ds-icon>
                    <span>
                      {this.dockerBusyAction === 'update' ? 'Mise à jour…' : 'Mettre à jour'}
                    </span>
                  </ds-trigger>
                )}

                {(st.api_healthy || st.container_running) && (
                  <ds-trigger
                    target="#v2n-app"
                    action={`openExternal:${JSON.stringify([st.dashboard_url])}`}
                    type="button"
                    mods="sm,stl-2"
                  >
                    <ds-icon type="eye"></ds-icon>
                    <span>Ouvrir Dashboard ({st.dashboard_url})</span>
                  </ds-trigger>
                )}

                {st.compose_exists && (
                  <ds-trigger
                    target="#v2n-settings"
                    action="loadDockerLogs"
                    type="button"
                    mods="sm,stl-3"
                    disabled={busy}
                  >
                    <ds-icon type="doc"></ds-icon>
                    <span>{this.dockerBusyAction === 'logs' ? 'Lecture…' : 'Voir les logs'}</span>
                  </ds-trigger>
                )}

                {st.container_exists && (
                  <ds-trigger
                    target="#v2n-settings"
                    action='dockerControl:["remove",false]'
                    type="button"
                    mods="sm,stl-1,danger"
                    disabled={busy || !st.docker_running}
                  >
                    <ds-icon type="trash"></ds-icon>
                    <span>Supprimer</span>
                  </ds-trigger>
                )}
              </div>

              <p class="v2n-muted">
                <strong>Prochaine étape après démarrage :</strong> ouvre le Dashboard FreeLLMAPI,
                ajoute au moins une clé gratuite (Groq, Gemini, OpenRouter…) dans <em>Keys</em>,
                puis colle ta <strong>clé API unifiée</strong> dans le champ ci-dessous. Dossier
                Docker Compose : <code>{st.compose_dir}</code>.
              </p>

              {this.dockerOutput && (
                <ds-panel type="collapsible" expanded>
                  <span slot="title">Sortie de la dernière opération Docker</span>
                  <pre class="v2n-logs-box">{this.dockerOutput}</pre>
                </ds-panel>
              )}

              {this.dockerLogs !== null && (
                <ds-panel type="collapsible" expanded>
                  <span slot="title">Logs du conteneur voice2notes-freellmapi</span>
                  <pre class="v2n-logs-box">{this.dockerLogs}</pre>
                </ds-panel>
              )}
            </div>
          ) : null}
        </div>
      </ds-block>
    );
  }

  private renderUsageCard() {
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
            <div>
              <ds-title block>
                <h2>Consommation des LLM</h2>
              </ds-title>
              <p class="v2n-muted">
                Suivi cumulé par modèle et par source (Local vs Externe / Backup).
              </p>
            </div>
            <div class="v2n-actions-row">
              <ds-trigger
                target="#v2n-app"
                action="refreshUsage"
                type="button"
                mods="sm,stl-2"
              >
                <ds-icon type="arrows-cw"></ds-icon>
                <span>Actualiser</span>
              </ds-trigger>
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

          <div class="v2n-kpi-grid">
            <div class="v2n-kpi-tile">
              <span class="v2n-muted">Requêtes</span>
              <strong>{formatNumber(usage.total_requests)}</strong>
            </div>
            <div class="v2n-kpi-tile">
              <span class="v2n-muted">Tokens totaux</span>
              <strong>{formatNumber(usage.total_tokens)}</strong>
              <small class="v2n-muted">
                {formatNumber(usage.total_prompt_tokens)} in /{' '}
                {formatNumber(usage.total_completion_tokens)} out
              </small>
            </div>
            <div class="v2n-kpi-tile">
              <span class="v2n-muted">Bascules secours</span>
              <strong>{formatNumber(usage.total_failovers)}</strong>
            </div>
            <div class="v2n-kpi-tile">
              <span class="v2n-muted">Quotas 429</span>
              <strong>{formatNumber(usage.total_rate_limits)}</strong>
            </div>
          </div>

          {usage.by_model.length > 0 ? (
            <div class="v2n-stack">
              {usage.by_model.map((m) => {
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
                        <ds-badge type={m.endpoint === 'backup_server' ? 'warning' : 'success'}>
                          {m.endpoint === 'backup_server' ? 'Externe / Backup' : 'Local'}
                        </ds-badge>
                        {m.rate_limit_errors > 0 && (
                          <ds-badge type="error">429 ×{m.rate_limit_errors}</ds-badge>
                        )}
                      </div>
                    </div>
                    <div class="v2n-usage-bar" aria-hidden="true">
                      <div class="v2n-usage-bar__fill" style={{ width: `${pct}%` }}></div>
                    </div>
                    <div class="v2n-usage-row__meta v2n-muted">
                      <span>
                        {formatNumber(m.requests)} req • {formatNumber(m.total_tokens)} tokens (
                        {formatNumber(m.prompt_tokens)} in / {formatNumber(m.completion_tokens)}{' '}
                        out)
                        {m.audio_bytes > 0 ? ` • ${(m.audio_bytes / 1024).toFixed(1)} Ko audio` : ''}
                      </span>
                      <span>Dernier appel : {formatDate(m.last_used_at)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p class="v2n-muted">
              Aucune consommation enregistrée pour le moment. Lance un nettoyage IA ou une question
              Assistant pour voir le détail par modèle.
            </p>
          )}
        </div>
      </ds-block>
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
                <ds-alert type="error" heading="Impossible de charger la configuration">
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
    const gitRemote = cfg.sync.git_remote ?? {
      remote_url: '',
      branch: 'main',
      auto_push: false,
      auth_token: '',
    };
    const ftp = this.getBackupTarget('ftp_backup');
    const gdrive = this.getBackupTarget('google_drive_backup');
    const externals = cfg.llm.external_sources ?? [];
    const backup = cfg.llm.backup_server ?? {
      base_url: '',
      api_key: '',
      enabled: false,
      timeout_ms: 6000,
    };

    return (
      <form class="v2n-stack" noValidate onSubmit={(ev) => void this.handleSave(ev)}>
        <div class="v2n-settings-header">
          <div>
            <ds-title block>
              <h1 id="v2n-settings-title">Paramètres</h1>
            </ds-title>
            <p class="v2n-muted">
              Organisés par thème : Dépôt Git, FreeLLMAPI &amp; Docker, Sources IA externes,
              Consommation, Apparence &amp; Voix.
            </p>
          </div>
          <div class="v2n-actions-row">
            <ds-trigger
              target="#v2n-settings"
              action="probeAll"
              type="button"
              mods="sm,stl-2"
              disabled={this.probing}
            >
              <ds-icon type="arrows-cw"></ds-icon>
              <span>{this.probing ? 'Test IA…' : 'Tester les LLM'}</span>
            </ds-trigger>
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
          {/* ONGLET 1 : Dépôt Git & Sync */}
          <ds-panel
            expanded={this.activeTab === 'git'}
            onPanelShow={(ev) => this.selectTab('git', ev)}
          >
            <span slot="title" class="v2n-tab-title">
              <ds-icon type="folder"></ds-icon>
              <span>Dépôt Git &amp; Sync</span>
            </span>

            <div class="v2n-stack">
              <ds-block section class="v2n-card" label="Dépôt Git de stockage">
                <div class="v2n-stack">
                  <div class="v2n-list-header">
                    <div>
                      <ds-title block>
                        <h2>Dépôt Git de stockage (Local &amp; Remote)</h2>
                      </ds-title>
                      <p class="v2n-muted">
                        Toutes tes notes Markdown et tes enregistrements sont versionnés en Git dans
                        ce dossier et synchronisables avec ton dépôt distant (GitHub, GitLab,
                        Gitea…).
                      </p>
                    </div>
                    <ds-badge type={gitRemote.remote_url ? 'success' : 'neutral'}>
                      {gitRemote.remote_url ? 'Remote configuré' : 'Local uniquement'}
                    </ds-badge>
                  </div>

                  <div class="v2n-path-row">
                    <ds-field label="Dossier local du dépôt Git (vault)">
                      <input
                        type="text"
                        value={cfg.vault_path}
                        onInput={(ev) =>
                          this.patchDraft(
                            (c) => (c.vault_path = (ev.target as HTMLInputElement).value),
                          )
                        }
                      />
                    </ds-field>
                    {desktop && (
                      <div class="v2n-actions-row">
                        <ds-trigger
                          target="#v2n-settings"
                          action="pickFolder"
                          type="button"
                          mods="sm,stl-2"
                        >
                          <ds-icon type="folder"></ds-icon>
                          <span>Parcourir…</span>
                        </ds-trigger>
                        <ds-trigger
                          target="#v2n-settings"
                          action="openVault"
                          type="button"
                          mods="sm,stl-3"
                        >
                          <ds-icon type="folder-open"></ds-icon>
                          <span>Ouvrir</span>
                        </ds-trigger>
                      </div>
                    )}
                  </div>

                  <ds-field label="URL du dépôt Git distant (HTTPS ou SSH)">
                    <input
                      type="text"
                      value={gitRemote.remote_url}
                      placeholder="https://github.com/utilisateur/mes-notes.git"
                      onInput={(ev) => {
                        const url = (ev.target as HTMLInputElement).value;
                        this.patchDraft((c) => {
                          c.sync.git_remote = url.trim()
                            ? { ...gitRemote, remote_url: url }
                            : null;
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
                          const branch = (ev.target as HTMLInputElement).value;
                          this.patchDraft((c) => {
                            if (c.sync.git_remote) c.sync.git_remote.branch = branch || 'main';
                          });
                        }}
                      />
                    </ds-field>
                    <ds-field label="Token d'accès HTTPS (PAT GitHub / GitLab)">
                      <input
                        type="password"
                        value={gitRemote.auth_token ?? ''}
                        autocomplete="off"
                        placeholder="ghp_... (optionnel si dépôt public ou SSH)"
                        onInput={(ev) => {
                          const tok = (ev.target as HTMLInputElement).value;
                          this.patchDraft((c) => {
                            if (c.sync.git_remote) c.sync.git_remote.auth_token = tok || null;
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
                        const checked = (ev.target as HTMLInputElement).checked;
                        this.patchDraft((c) => {
                          if (c.sync.git_remote) c.sync.git_remote.auto_push = checked;
                        });
                      }}
                    />
                    <span>
                      Pousser automatiquement vers le dépôt distant lors des synchronisations
                    </span>
                  </label>

                  <div class="v2n-grid-2">
                    <ds-field label="Auteur Git (nom)">
                      <input
                        type="text"
                        value={cfg.git_author.name}
                        onInput={(ev) =>
                          this.patchDraft(
                            (c) => (c.git_author.name = (ev.target as HTMLInputElement).value),
                          )
                        }
                      />
                    </ds-field>
                    <ds-field label="Auteur Git (email)">
                      <input
                        type="email"
                        value={cfg.git_author.email}
                        onInput={(ev) =>
                          this.patchDraft(
                            (c) => (c.git_author.email = (ev.target as HTMLInputElement).value),
                          )
                        }
                      />
                    </ds-field>
                  </div>

                  <ds-panel type="collapsible">
                    <span slot="title">Backup optionnel 1 : FTP (working tree Markdown)</span>
                    <div class="v2n-stack">
                      <label class="v2n-checkbox-row">
                        <input
                          type="checkbox"
                          checked={ftp.enabled}
                          onChange={(ev) =>
                            this.patchBackupTarget('ftp_backup', {
                              enabled: (ev.target as HTMLInputElement).checked,
                            })
                          }
                        />
                        <span>Activer le backup FTP</span>
                      </label>
                      <div class="v2n-grid-2">
                        <ds-field label="Hôte:Port FTP">
                          <input
                            type="text"
                            value={ftp.endpoint}
                            placeholder="192.168.1.50:21"
                            onInput={(ev) =>
                              this.patchBackupTarget('ftp_backup', {
                                endpoint: (ev.target as HTMLInputElement).value,
                              })
                            }
                          />
                        </ds-field>
                        <ds-field label="Répertoire distant">
                          <input
                            type="text"
                            value={ftp.remote_dir}
                            onInput={(ev) =>
                              this.patchBackupTarget('ftp_backup', {
                                remote_dir: (ev.target as HTMLInputElement).value,
                              })
                            }
                          />
                        </ds-field>
                      </div>
                      <div class="v2n-grid-2">
                        <ds-field label="Utilisateur FTP">
                          <input
                            type="text"
                            value={ftp.username ?? ''}
                            onInput={(ev) =>
                              this.patchBackupTarget('ftp_backup', {
                                username: (ev.target as HTMLInputElement).value || null,
                              })
                            }
                          />
                        </ds-field>
                        <ds-field label="Mot de passe FTP">
                          <input
                            type="password"
                            value={ftp.secret ?? ''}
                            autocomplete="off"
                            onInput={(ev) =>
                              this.patchBackupTarget('ftp_backup', {
                                secret: (ev.target as HTMLInputElement).value || null,
                              })
                            }
                          />
                        </ds-field>
                      </div>
                    </div>
                  </ds-panel>

                  <ds-panel type="collapsible">
                    <span slot="title">Backup optionnel 2 : Google Drive</span>
                    <div class="v2n-stack">
                      <label class="v2n-checkbox-row">
                        <input
                          type="checkbox"
                          checked={gdrive.enabled}
                          onChange={(ev) =>
                            this.patchBackupTarget('google_drive_backup', {
                              enabled: (ev.target as HTMLInputElement).checked,
                            })
                          }
                        />
                        <span>Activer le backup Google Drive</span>
                      </label>
                      <div class="v2n-grid-2">
                        <ds-field label="ID du dossier Google Drive">
                          <input
                            type="text"
                            value={gdrive.endpoint}
                            placeholder="1A2b3C..."
                            onInput={(ev) =>
                              this.patchBackupTarget('google_drive_backup', {
                                endpoint: (ev.target as HTMLInputElement).value,
                              })
                            }
                          />
                        </ds-field>
                        <ds-field label="Jeton OAuth2 Drive">
                          <input
                            type="password"
                            value={gdrive.secret ?? ''}
                            autocomplete="off"
                            onInput={(ev) =>
                              this.patchBackupTarget('google_drive_backup', {
                                secret: (ev.target as HTMLInputElement).value || null,
                              })
                            }
                          />
                        </ds-field>
                      </div>
                    </div>
                  </ds-panel>

                  <div class="v2n-actions-row">
                    <ds-trigger
                      target="#v2n-settings"
                      action="syncVault"
                      type="button"
                      mods="sm,stl-2"
                      disabled={this.syncing}
                    >
                      <ds-icon type="upload-cloud"></ds-icon>
                      <span>
                        {this.syncing ? 'Synchronisation…' : 'Synchroniser le dépôt maintenant'}
                      </span>
                    </ds-trigger>
                  </div>

                  {this.lastSyncReport && (
                    <ds-alert
                      type={this.lastSyncReport.warnings.length > 0 ? 'warning' : 'success'}
                      heading="Dernière synchronisation"
                    >
                      {[
                        this.lastSyncReport.primary
                          ? `Git : ${this.lastSyncReport.primary.pulled_files} reçu(s), ${this.lastSyncReport.primary.pushed_files} envoyé(s), ${this.lastSyncReport.primary.conflicts.length} conflit(s).`
                          : 'Mode local uniquement.',
                        ...this.lastSyncReport.backups.map(
                          (b) =>
                            `${b.backend} : ${b.pushed_files} envoyé(s), ${b.pulled_files} reçu(s).`,
                        ),
                        ...this.lastSyncReport.warnings,
                      ].join(' ')}
                    </ds-alert>
                  )}
                </div>
              </ds-block>
            </div>
          </ds-panel>

          {/* ONGLET 2 : FreeLLMAPI & Docker */}
          <ds-panel
            expanded={this.activeTab === 'local-ai'}
            onPanelShow={(ev) => this.selectTab('local-ai', ev)}
          >
            <span slot="title" class="v2n-tab-title">
              <ds-icon type="sliders"></ds-icon>
              <span>{desktop ? 'FreeLLMAPI & Docker' : 'FreeLLMAPI'}</span>
            </span>

            <div class="v2n-stack">
              {desktop && this.renderDockerCard()}

              <ds-block section class="v2n-card" label="Connexion FreeLLMAPI locale">
                <div class="v2n-stack">
                  <ds-title block>
                    <h2>
                      {desktop
                        ? 'Connexion FreeLLMAPI locale (instance primaire)'
                        : 'Connexion FreeLLMAPI (Termux local ou serveur distant)'}
                    </h2>
                  </ds-title>
                  <p class="v2n-muted">
                    {desktop ? (
                      <span>
                        Routeur local compatible OpenAI : utilise le conteneur Docker ci-dessus
                        (port <code>3001</code>) ou l'application FreeLLMAPI Desktop Windows (port{' '}
                        <code>31415</code>), ou désactive-le pour n'utiliser que des sources
                        externes.
                      </span>
                    ) : (
                      <span>
                        Connecte ton instance FreeLLMAPI (PC / serveur Docker sur ton réseau local ou
                        Tailscale, ou Termux local sur le port <code>3001</code>), ou désactive-la
                        pour utiliser directement Groq, OpenRouter ou Gemini dans l'onglet Sources
                        IA externes.
                      </span>
                    )}
                  </p>

                  <div class="v2n-actions-row">
                    <label class="v2n-checkbox-row">
                      <input
                        type="checkbox"
                        checked={cfg.llm.primary_local.enabled}
                        onChange={(ev) =>
                          this.patchDraft(
                            (c) =>
                              (c.llm.primary_local.enabled = (
                                ev.target as HTMLInputElement
                              ).checked),
                          )
                        }
                      />
                      <span>Activer l'instance locale</span>
                    </label>
                    <ds-trigger
                      target="#v2n-settings"
                      action='setLocalUrl:["http://127.0.0.1:3001/v1"]'
                      type="control"
                      class="v2n-chip"
                    >
                      Port Docker (3001)
                    </ds-trigger>
                    <ds-trigger
                      target="#v2n-settings"
                      action='setLocalUrl:["http://127.0.0.1:31415/v1"]'
                      type="control"
                      class="v2n-chip"
                    >
                      Port Desktop Windows (31415)
                    </ds-trigger>
                  </div>

                  <div class="v2n-grid-2">
                    <ds-field label="URL locale (/v1)">
                      <input
                        type="url"
                        value={cfg.llm.primary_local.base_url}
                        onInput={(ev) =>
                          this.patchDraft(
                            (c) =>
                              (c.llm.primary_local.base_url = (
                                ev.target as HTMLInputElement
                              ).value),
                          )
                        }
                      />
                    </ds-field>
                    <ds-field label="Clé API unifiée (locale)">
                      <input
                        type="password"
                        value={cfg.llm.primary_local.api_key}
                        autocomplete="off"
                        placeholder="Clé unifiée affichée dans le Dashboard FreeLLMAPI"
                        onInput={(ev) =>
                          this.patchDraft(
                            (c) =>
                              (c.llm.primary_local.api_key = (ev.target as HTMLInputElement).value),
                          )
                        }
                      />
                    </ds-field>
                  </div>

                  <div class="v2n-grid-2">
                    <ds-field label="Stratégie / modèle par défaut">
                      <input
                        type="text"
                        value={cfg.agent.model}
                        onInput={(ev) => {
                          const m = (ev.target as HTMLInputElement).value;
                          this.patchDraft((c) => {
                            c.agent.model = m;
                            c.llm.competency.default_model = m;
                          });
                        }}
                      />
                    </ds-field>
                    <ds-field label="Cooldown failover (secondes)">
                      <input
                        type="number"
                        min={5}
                        max={3600}
                        value={cfg.llm.primary_cooldown_secs}
                        onInput={(ev) =>
                          this.patchDraft(
                            (c) =>
                              (c.llm.primary_cooldown_secs = Math.max(
                                5,
                                Number((ev.target as HTMLInputElement).value) || 60,
                              )),
                          )
                        }
                      />
                    </ds-field>
                  </div>

                  <ds-field label="Modèles compétents attendus (optionnel, séparés par virgule)">
                    <input
                      type="text"
                      value={cfg.llm.competency.preferred_model_patterns.join(', ')}
                      placeholder="Vide = tout modèle prêt convient (ex: gemini, llama-3.3-70b, qwen)"
                      onInput={(ev) => {
                        const list = (ev.target as HTMLInputElement).value
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean);
                        this.patchDraft((c) => {
                          c.llm.competency.preferred_model_patterns = list;
                        });
                      }}
                    />
                  </ds-field>

                  <div class="v2n-actions-row">
                    <ds-trigger
                      target="#v2n-settings"
                      action="probeAll"
                      type="button"
                      mods="sm,stl-1"
                      disabled={this.probing}
                    >
                      <ds-icon type="arrows-cw"></ds-icon>
                      <span>
                        {this.probing ? 'Test en cours…' : 'Tester la connexion FreeLLMAPI'}
                      </span>
                    </ds-trigger>
                  </div>

                  {this.probeReport && (
                    <div class="v2n-stack">
                      {this.renderDiagnosticAlert('Instance Locale', this.probeReport.primary)}
                      {this.probeReport.backup &&
                        this.renderDiagnosticAlert('Serveur Backup', this.probeReport.backup)}
                      {this.probeReport.externals.map((ext) =>
                        this.renderDiagnosticAlert(`Externe : ${ext.name}`, ext.diagnostic),
                      )}
                    </div>
                  )}
                </div>
              </ds-block>
            </div>
          </ds-panel>

          {/* ONGLET 3 : Sources IA externes */}
          <ds-panel
            expanded={this.activeTab === 'external-ai'}
            onPanelShow={(ev) => this.selectTab('external-ai', ev)}
          >
            <span slot="title" class="v2n-tab-title">
              <ds-icon type="upload-cloud"></ds-icon>
              <span>Sources IA externes ({externals.length})</span>
            </span>

            <div class="v2n-stack">
              <ds-block section class="v2n-card" label="Sources FreeLLMAPI et fournisseurs externes">
                <div class="v2n-stack">
                  <ds-title block>
                    <h2>Sources FreeLLMAPI &amp; Fournisseurs Externes ({externals.length})</h2>
                  </ds-title>
                  <p class="v2n-muted">
                    Chaque source externe est interrogée dans son ordre de priorité si l'instance
                    locale est absente ou saturée (HTTP 429). Connecte un serveur FreeLLMAPI distant
                    ou directement Groq, OpenRouter, Gemini, Mistral, Ollama…
                  </p>

                  <div class="v2n-chip-row" aria-label="Ajouter une source externe">
                    {PRESETS.map((p) => (
                      <ds-trigger
                        key={p.key}
                        target="#v2n-settings"
                        action={`addPresetByKey:${JSON.stringify([p.key])}`}
                        type="control"
                        class="v2n-chip"
                      >
                        {p.label}
                      </ds-trigger>
                    ))}
                  </div>

                  {externals.length > 0 ? (
                    <div class="v2n-stack">
                      {externals.map((src, idx) => {
                        const diag =
                          this.singleProbes[src.id] ??
                          this.probeReport?.externals.find((e) => e.id === src.id)?.diagnostic;
                        return (
                          <div class="v2n-subform" key={src.id}>
                            <div class="v2n-list-header">
                              <div class="v2n-actions-row">
                                <ds-badge type="info">#{idx + 1}</ds-badge>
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

                            <div class="v2n-grid-2">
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
                              <ds-field label="Modèle forcé (optionnel)">
                                <input
                                  type="text"
                                  value={src.model_override ?? ''}
                                  placeholder="Vide = stratégie globale (auto:smart)"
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
                            </div>

                            <div class="v2n-grid-2">
                              <ds-field label="Timeout (ms)">
                                <input
                                  type="number"
                                  min={1000}
                                  max={60000}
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

                            {diag && this.renderDiagnosticAlert(`Diagnostic — ${src.name}`, diag)}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p class="v2n-muted">
                      Aucune source externe configurée. Clique sur un des boutons ci-dessus pour en
                      ajouter une.
                    </p>
                  )}

                  <ds-panel type="collapsible">
                    <span slot="title">Serveur Backup dédié (compatibilité avancée)</span>
                    <div class="v2n-stack">
                      <label class="v2n-checkbox-row">
                        <input
                          type="checkbox"
                          checked={backup.enabled}
                          onChange={(ev) => {
                            const enabled = (ev.target as HTMLInputElement).checked;
                            this.patchDraft((c) => {
                              c.llm.backup_server =
                                enabled || backup.base_url ? { ...backup, enabled } : null;
                            });
                          }}
                        />
                        <span>Activer le serveur backup dédié</span>
                      </label>
                      <div class="v2n-grid-2">
                        <ds-field label="URL serveur backup">
                          <input
                            type="url"
                            value={backup.base_url}
                            placeholder="https://freellm.mon-serveur.ts.net/v1"
                            onInput={(ev) => {
                              const base_url = (ev.target as HTMLInputElement).value;
                              this.patchDraft((c) => {
                                c.llm.backup_server =
                                  base_url.trim() || backup.enabled
                                    ? { ...backup, base_url }
                                    : null;
                              });
                            }}
                          />
                        </ds-field>
                        <ds-field label="Clé API backup">
                          <input
                            type="password"
                            value={backup.api_key}
                            autocomplete="off"
                            onInput={(ev) => {
                              const api_key = (ev.target as HTMLInputElement).value;
                              this.patchDraft((c) => {
                                if (c.llm.backup_server) c.llm.backup_server.api_key = api_key;
                              });
                            }}
                          />
                        </ds-field>
                      </div>
                    </div>
                  </ds-panel>

                  <div class="v2n-actions-row">
                    <ds-trigger
                      target="#v2n-settings"
                      action="probeAll"
                      type="button"
                      mods="sm,stl-1"
                      disabled={this.probing}
                    >
                      <ds-icon type="arrows-cw"></ds-icon>
                      <span>
                        {this.probing ? 'Test en cours…' : 'Tester toutes les sources LLM'}
                      </span>
                    </ds-trigger>
                  </div>

                  {this.probeReport && (
                    <div class="v2n-stack">
                      {this.renderDiagnosticAlert('Instance Locale', this.probeReport.primary)}
                      {this.probeReport.backup &&
                        this.renderDiagnosticAlert('Serveur Backup', this.probeReport.backup)}
                      {this.probeReport.externals.map((ext) =>
                        this.renderDiagnosticAlert(`Externe : ${ext.name}`, ext.diagnostic),
                      )}
                    </div>
                  )}
                </div>
              </ds-block>
            </div>
          </ds-panel>

          {/* ONGLET 4 : Consommation IA */}
          <ds-panel
            expanded={this.activeTab === 'usage'}
            onPanelShow={(ev) => this.selectTab('usage', ev)}
          >
            <span slot="title" class="v2n-tab-title">
              <ds-icon type="info"></ds-icon>
              <span>Consommation IA</span>
            </span>

            <div class="v2n-stack">{this.renderUsageCard()}</div>
          </ds-panel>

          {/* ONGLET 5 : Apparence & Voix */}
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
                            };
                          })
                        }
                      />
                      <span>
                        Réduire dans la zone de notification (tray) au lieu de quitter à la
                        fermeture
                      </span>
                    </label>
                    <p class="v2n-muted">
                      <strong>Raccourci global :</strong> <code>Ctrl + Shift + Espace</code> démarre
                      ou arrête l'enregistrement depuis n'importe quelle application Windows.
                    </p>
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
