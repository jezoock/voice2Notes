import type {
  AppConfig,
  BackupTargetConfig,
  InstanceDiagnostic,
  LlmProbeReport,
  MultiSyncReport,
} from '../types';
import { escapeHtml } from '../utils/html';

export interface SettingsViewState {
  config: AppConfig | null;
  probeReport: LlmProbeReport | null;
  probing: boolean;
  saving: boolean;
  syncing: boolean;
  lastSyncReport: MultiSyncReport | null;
}

export interface SettingsHandlers {
  onSave: (config: AppConfig) => void;
  onProbe: () => void;
  onSyncNow: () => void;
  onOpenShortcutSettings: (target: 'assistant' | 'accessibility' | 'app_details') => void;
}

function renderDiagnostic(label: string, diag: InstanceDiagnostic): string {
  const alertType = diag.competent_ready ? 'success' : diag.reachable ? 'warning' : 'error';
  const details = diag.competent_ready
    ? `${diag.competent_ready_models.length} modèle(s) compétent(s) prêt(s) : ${diag.competent_ready_models.slice(0, 4).join(', ')}`
    : diag.error
      ? diag.error
      : `Joignable (${diag.total_ready_models} modèle(s) ready), mais aucun modèle compétent disponible → failover actif.`;
  return `<ds-alert type="${alertType}" heading="${escapeHtml(label)}">${escapeHtml(details)}</ds-alert>`;
}

export function renderSettingsView(state: SettingsViewState): string {
  if (!state.config) {
    return '<section class="v2n-card"><ds-loader label="Chargement des paramètres" show-label></ds-loader></section>';
  }

  const cfg = state.config;
  const backup = cfg.llm.backup_server ?? {
    base_url: '',
    api_key: '',
    enabled: false,
    timeout_ms: 6000,
  };
  const gitRemote = cfg.sync.git_remote ?? {
    remote_url: '',
    branch: 'main',
    auto_push: false,
    auth_token: '',
  };
  const ftpTarget = cfg.sync.backup_targets.find((t) => t.kind === 'ftp_backup');
  const gdriveTarget = cfg.sync.backup_targets.find((t) => t.kind === 'google_drive_backup');

  return `
    <form id="v2n-settings-form" class="v2n-stack">
      <section class="v2n-card v2n-stack">
        <ds-panel type="collapsible" expanded>
          <span slot="title">FreeLLMAPI — Instance Primaire (Téléphone)</span>
          <div class="v2n-stack">
            <ds-toggle type="switch" name="primary_enabled" ${cfg.llm.primary_local.enabled ? 'checked' : ''}>
              Activer l'instance locale téléphone
            </ds-toggle>
            <ds-field label="URL locale (/v1)">
              <input name="primary_url" type="url" value="${escapeHtml(cfg.llm.primary_local.base_url)}" required />
            </ds-field>
            <ds-field label="Clé API unifiée (locale)">
              <input name="primary_key" type="password" value="${escapeHtml(cfg.llm.primary_local.api_key)}" autocomplete="off" />
            </ds-field>
            <div class="v2n-grid-2">
              <ds-field label="Stratégie / profil modèle">
                <input name="agent_model" type="text" value="${escapeHtml(cfg.agent.model)}" />
              </ds-field>
              <ds-field label="Cooldown failover (secondes)">
                <input name="cooldown_secs" type="number" min="5" max="3600" value="${cfg.llm.primary_cooldown_secs}" />
              </ds-field>
            </div>
            <ds-field label="Modèles compétents attendus (fragments séparés par virgule)">
              <input
                name="competent_patterns"
                type="text"
                value="${escapeHtml(cfg.llm.competency.preferred_model_patterns.join(', '))}"
                placeholder="gemini, llama-3.3-70b, qwen"
              />
            </ds-field>
          </div>
        </ds-panel>

        <ds-panel type="collapsible" expanded>
          <span slot="title">FreeLLMAPI — Instance Backup (Serveur distant)</span>
          <div class="v2n-stack">
            <ds-toggle type="switch" name="backup_enabled" ${backup.enabled ? 'checked' : ''}>
              Basculer automatiquement si les tokens des modèles compétents locaux sont épuisés
            </ds-toggle>
            <ds-field label="URL serveur backup (HTTPS / Tailscale)">
              <input
                name="backup_url"
                type="url"
                value="${escapeHtml(backup.base_url)}"
                placeholder="https://freellm.mon-serveur.ts.net/v1"
              />
            </ds-field>
            <ds-field label="Clé API unifiée (backup)">
              <input name="backup_key" type="password" value="${escapeHtml(backup.api_key)}" autocomplete="off" />
            </ds-field>
          </div>
        </ds-panel>

        <div class="v2n-actions-row">
          <button id="v2n-probe-llm" type="button" class="v2n-icon-btn" ${state.probing ? 'disabled' : ''}>
            <ds-icon type="arrows-cw"></ds-icon>
            <span>${state.probing ? 'Test en cours…' : 'Tester Primaire & Backup'}</span>
          </button>
        </div>

        ${
          state.probeReport
            ? `
              <div class="v2n-stack">
                ${renderDiagnostic('Instance Primaire (Téléphone)', state.probeReport.primary)}
                ${
                  state.probeReport.backup
                    ? renderDiagnostic('Instance Backup (Serveur)', state.probeReport.backup)
                    : '<ds-alert type="info" heading="Instance Backup non configurée">Ajoute une URL de serveur backup pour activer la bascule automatique.</ds-alert>'
                }
              </div>
            `
            : ''
        }
      </section>

      <section class="v2n-card v2n-stack">
        <ds-panel type="collapsible" expanded>
          <span slot="title">Commandes vocales</span>
          <div class="v2n-grid-2">
            <ds-field label="Mot de réveil">
              <input name="wake_word" type="text" value="${escapeHtml(cfg.voice.wake_word)}" required />
            </ds-field>
            <ds-field label="Langue">
              <input name="language" type="text" value="${escapeHtml(cfg.voice.language)}" required />
            </ds-field>
          </div>
        </ds-panel>

        <ds-panel type="collapsible" expanded>
          <span slot="title">Dépôt Git Markdown & Synchronisation (Défaut + Backups)</span>
          <div class="v2n-stack">
            <ds-field label="Chemin local du vault">
              <input name="vault_path" type="text" value="${escapeHtml(cfg.vault_path)}" required />
            </ds-field>
            <div class="v2n-grid-2">
              <ds-field label="Auteur Git (nom)">
                <input name="git_name" type="text" value="${escapeHtml(cfg.git_author.name)}" required />
              </ds-field>
              <ds-field label="Auteur Git (email)">
                <input name="git_email" type="email" value="${escapeHtml(cfg.git_author.email)}" required />
              </ds-field>
            </div>
            <ds-field label="URL Git Remote (fonctionnement par défaut)">
              <input
                name="git_remote_url"
                type="text"
                value="${escapeHtml(gitRemote.remote_url)}"
                placeholder="https://github.com/utilisateur/mes-notes.git"
              />
            </ds-field>
            <div class="v2n-grid-2">
              <ds-field label="Branche distante">
                <input name="git_remote_branch" type="text" value="${escapeHtml(gitRemote.branch)}" />
              </ds-field>
              <ds-field label="Token Git HTTPS (optionnel)">
                <input name="git_remote_token" type="password" value="${escapeHtml(gitRemote.auth_token ?? '')}" autocomplete="off" />
              </ds-field>
            </div>

            <ds-panel type="collapsible">
              <span slot="title">Backup optionnel 1 : FTP (working tree Markdown hors .git/)</span>
              <div class="v2n-stack">
                <ds-toggle type="switch" name="ftp_enabled" ${ftpTarget?.enabled ? 'checked' : ''}>
                  Activer le backup FTP
                </ds-toggle>
                <div class="v2n-grid-2">
                  <ds-field label="Hôte:Port FTP">
                    <input name="ftp_endpoint" type="text" value="${escapeHtml(ftpTarget?.endpoint ?? '')}" placeholder="192.168.1.50:21" />
                  </ds-field>
                  <ds-field label="Répertoire distant">
                    <input name="ftp_dir" type="text" value="${escapeHtml(ftpTarget?.remote_dir ?? '/voice2notes')}" />
                  </ds-field>
                </div>
                <div class="v2n-grid-2">
                  <ds-field label="Utilisateur FTP">
                    <input name="ftp_user" type="text" value="${escapeHtml(ftpTarget?.username ?? '')}" />
                  </ds-field>
                  <ds-field label="Mot de passe FTP">
                    <input name="ftp_pass" type="password" value="${escapeHtml(ftpTarget?.secret ?? '')}" autocomplete="off" />
                  </ds-field>
                </div>
              </div>
            </ds-panel>

            <ds-panel type="collapsible">
              <span slot="title">Backup optionnel 2 : Google Drive (working tree Markdown hors .git/)</span>
              <div class="v2n-stack">
                <ds-toggle type="switch" name="gdrive_enabled" ${gdriveTarget?.enabled ? 'checked' : ''}>
                  Activer le backup Google Drive
                </ds-toggle>
                <div class="v2n-grid-2">
                  <ds-field label="ID du dossier Google Drive">
                    <input name="gdrive_folder" type="text" value="${escapeHtml(gdriveTarget?.endpoint ?? '')}" placeholder="1A2b3C..." />
                  </ds-field>
                  <ds-field label="Jeton OAuth2 Drive">
                    <input name="gdrive_token" type="password" value="${escapeHtml(gdriveTarget?.secret ?? '')}" autocomplete="off" />
                  </ds-field>
                </div>
              </div>
            </ds-panel>

            <div class="v2n-actions-row">
              <button id="v2n-sync-now" type="button" class="v2n-icon-btn" ${state.syncing ? 'disabled' : ''}>
                <ds-icon type="upload-cloud"></ds-icon>
                <span>${state.syncing ? 'Synchronisation…' : 'Synchroniser maintenant'}</span>
              </button>
            </div>

            ${
              state.lastSyncReport
                ? `
                  <ds-alert type="${state.lastSyncReport.warnings.length > 0 ? 'warning' : 'success'}" heading="Dernière synchronisation">
                    ${escapeHtml(
                      [
                        state.lastSyncReport.primary
                          ? `Git : ${state.lastSyncReport.primary.pulled_files} reçu(s), ${state.lastSyncReport.primary.pushed_files} envoyé(s), ${state.lastSyncReport.primary.conflicts.length} conflit(s).`
                          : 'Mode local uniquement.',
                        ...state.lastSyncReport.backups.map(
                          (b) => `${b.backend} : ${b.pushed_files} envoyé(s), ${b.pulled_files} reçu(s).`,
                        ),
                        ...state.lastSyncReport.warnings,
                      ].join(' '),
                    )}
                  </ds-alert>
                `
                : ''
            }
          </div>
        </ds-panel>

        <ds-panel type="collapsible">
          <span slot="title">Raccourcis matériels Android & Desktop</span>
          <div class="v2n-stack">
            <p class="v2n-muted">
              <strong>Android :</strong> Assistant par défaut (appui long Power), double appui Power
              (Samsung Touche latérale / Pixel Quick Tap via <code>com.jezoock.voice2notes.ACTION_TOGGLE_RECORDING</code>),
              tuile rapide, widget 1×1, ou appui simultané Volume + / Volume −.
              <br />
              <strong>Desktop (Phase 3) :</strong> raccourci clavier global <code>Ctrl + Shift + Espace</code> pour lancer la dictée depuis n'importe quelle fenêtre.
            </p>
            <div class="v2n-actions-row">
              <button type="button" class="v2n-icon-btn" data-shortcut-target="assistant">
                <span>Assistant par défaut (Power)</span>
              </button>
              <button type="button" class="v2n-icon-btn" data-shortcut-target="accessibility">
                <span>Accessibilité (Volume +/−)</span>
              </button>
              <button type="button" class="v2n-icon-btn" data-shortcut-target="app_details">
                <span>Permissions app</span>
              </button>
            </div>
          </div>
        </ds-panel>

        <div class="v2n-actions-row">
          <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary" ${state.saving ? 'disabled' : ''}>
            <ds-icon type="ok"></ds-icon>
            <span>${state.saving ? 'Enregistrement…' : 'Enregistrer les paramètres'}</span>
          </button>
        </div>
      </section>
    </form>
  `;
}

export function bindSettingsEvents(
  container: HTMLElement,
  state: SettingsViewState,
  handlers: SettingsHandlers,
): void {
  container.querySelector<HTMLButtonElement>('#v2n-probe-llm')?.addEventListener('click', () => {
    handlers.onProbe();
  });

  container.querySelector<HTMLButtonElement>('#v2n-sync-now')?.addEventListener('click', () => {
    handlers.onSyncNow();
  });

  container.querySelectorAll<HTMLButtonElement>('[data-shortcut-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.shortcutTarget as 'assistant' | 'accessibility' | 'app_details' | undefined;
      if (target) handlers.onOpenShortcutSettings(target);
    });
  });

  container.querySelector<HTMLFormElement>('#v2n-settings-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!state.config) return;
    const form = ev.currentTarget as HTMLFormElement;
    const val = (name: string): string =>
      form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value.trim() ?? '';
    const isChecked = (name: string): boolean => {
      const toggle = form.querySelector<HTMLElement & { checked?: boolean }>(`ds-toggle[name="${name}"]`);
      return Boolean(toggle?.checked);
    };

    const patterns = val('competent_patterns')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const backupUrl = val('backup_url');
    const backupEnabled = isChecked('backup_enabled');
    const remoteUrl = val('git_remote_url');
    const remoteToken = val('git_remote_token');

    const backupTargets: BackupTargetConfig[] = [];
    const ftpEndpoint = val('ftp_endpoint');
    const ftpEnabled = isChecked('ftp_enabled');
    if (ftpEndpoint || ftpEnabled) {
      backupTargets.push({
        kind: 'ftp_backup',
        endpoint: ftpEndpoint,
        remote_dir: val('ftp_dir') || '/voice2notes',
        enabled: ftpEnabled,
        username: val('ftp_user') || null,
        secret: val('ftp_pass') || null,
      });
    }
    const gdriveFolder = val('gdrive_folder');
    const gdriveEnabled = isChecked('gdrive_enabled');
    if (gdriveFolder || gdriveEnabled) {
      backupTargets.push({
        kind: 'google_drive_backup',
        endpoint: gdriveFolder,
        remote_dir: '',
        enabled: gdriveEnabled,
        username: null,
        secret: val('gdrive_token') || null,
      });
    }

    const updated: AppConfig = {
      ...structuredClone(state.config),
      vault_path: val('vault_path') || state.config.vault_path,
      git_author: {
        name: val('git_name') || 'voice2Notes',
        email: val('git_email') || 'voice2notes@local',
      },
      voice: {
        wake_word: val('wake_word') || 'Application',
        language: val('language') || 'fr',
      },
      agent: {
        ...state.config.agent,
        model: val('agent_model') || 'auto:smart',
      },
      llm: {
        primary_local: {
          ...state.config.llm.primary_local,
          enabled: isChecked('primary_enabled'),
          base_url: val('primary_url') || 'http://127.0.0.1:3001/v1',
          api_key: val('primary_key'),
        },
        backup_server:
          backupUrl || backupEnabled
            ? {
                base_url: backupUrl,
                api_key: val('backup_key'),
                enabled: backupEnabled,
                timeout_ms: state.config.llm.backup_server?.timeout_ms ?? 6000,
              }
            : null,
        competency: {
          default_model: val('agent_model') || 'auto:smart',
          preferred_model_patterns: patterns,
          min_ready_models: state.config.llm.competency.min_ready_models,
        },
        primary_cooldown_secs: Math.max(5, Number(val('cooldown_secs')) || 60),
      },
      sync: {
        ...state.config.sync,
        git_remote: remoteUrl
          ? {
              remote_url: remoteUrl,
              branch: val('git_remote_branch') || 'main',
              auto_push: state.config.sync.git_remote?.auto_push ?? false,
              auth_token: remoteToken || null,
            }
          : null,
        backup_targets: backupTargets,
      },
    };

    handlers.onSave(updated);
  });
}
