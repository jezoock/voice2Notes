import type {
  AppConfig,
  BackupTargetConfig,
  InstanceDiagnostic,
  LlmProbeReport,
  LlmUsageSummary,
  ModelUsageStats,
  MultiSyncReport,
} from '../types';
import { escapeHtml } from '../utils/html';

export interface SettingsViewState {
  config: AppConfig | null;
  configError: string | null;
  llmUsage: LlmUsageSummary | null;
  probeReport: LlmProbeReport | null;
  probing: boolean;
  saving: boolean;
  syncing: boolean;
  lastSyncReport: MultiSyncReport | null;
  isDesktop: boolean;
}

export interface SettingsHandlers {
  onSave: (config: AppConfig) => void;
  onReloadConfig: () => void;
  onProbe: () => void;
  onRefreshUsage: () => void;
  onResetUsage: () => void;
  onSyncNow: () => void;
  onPickVaultFolder: () => void;
  onOpenVaultFolder: () => void;
  onOpenShortcutSettings: (target: 'assistant' | 'app_details') => void;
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

function formatNumber(n: number): string {
  return n.toLocaleString('fr-FR');
}

function formatAudioKb(bytes: number): string {
  if (bytes <= 0) return '';
  return ` • ${(bytes / 1024).toFixed(1)} Ko audio`;
}

function formatRelativeDate(iso: string | null): string {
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

function renderUsageRow(item: ModelUsageStats, maxTokens: number, maxRequests: number): string {
  const pct =
    maxTokens > 0
      ? Math.max(4, Math.round((item.total_tokens / maxTokens) * 100))
      : maxRequests > 0
        ? Math.max(4, Math.round((item.requests / maxRequests) * 100))
        : 0;
  const endpointBadge =
    item.endpoint === 'backup_server'
      ? '<ds-badge type="warning">Backup</ds-badge>'
      : '<ds-badge type="success">Local</ds-badge>';

  return `
    <div class="v2n-usage-row">
      <div class="v2n-usage-row__head">
        <strong>${escapeHtml(item.model)}</strong>
        <div class="v2n-meta-row">
          ${endpointBadge}
          ${
            item.rate_limit_errors > 0
              ? `<ds-badge type="error">429 ×${item.rate_limit_errors}</ds-badge>`
              : ''
          }
        </div>
      </div>
      <div class="v2n-usage-bar" aria-hidden="true">
        <div class="v2n-usage-bar__fill" style="width:${pct}%"></div>
      </div>
      <div class="v2n-usage-row__meta v2n-muted">
        <span>
          ${formatNumber(item.requests)} req •
          ${formatNumber(item.total_tokens)} tokens
          (${formatNumber(item.prompt_tokens)} in / ${formatNumber(item.completion_tokens)} out)${formatAudioKb(item.audio_bytes)}
        </span>
        <span>Dernier appel : ${escapeHtml(formatRelativeDate(item.last_used_at))}</span>
      </div>
    </div>
  `;
}

function renderLlmUsageSection(state: SettingsViewState): string {
  const usage = state.llmUsage ?? {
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
  const maxRequests = usage.by_model.reduce((acc, m) => Math.max(acc, m.requests), 0);

  return `
    <section class="v2n-card v2n-stack" aria-label="Consommation des LLM">
      <div class="v2n-list-header">
        <div>
          <h2 class="v2n-h2">Consommation des LLM</h2>
          <p class="v2n-muted">
            Suivi cumulé par modèle et par instance (Local vs Serveur backup).
          </p>
        </div>
        <div class="v2n-actions-row">
          <button id="v2n-refresh-usage" type="button" class="v2n-icon-btn">
            <ds-icon type="arrows-cw"></ds-icon>
            <span>Actualiser</span>
          </button>
          <button id="v2n-reset-usage" type="button" class="v2n-icon-btn" ${usage.total_requests === 0 && usage.by_model.length === 0 ? 'disabled' : ''}>
            <ds-icon type="trash"></ds-icon>
            <span>Réinitialiser</span>
          </button>
        </div>
      </div>

      <div class="v2n-kpi-grid">
        <div class="v2n-kpi-tile">
          <span class="v2n-muted">Requêtes</span>
          <strong>${formatNumber(usage.total_requests)}</strong>
        </div>
        <div class="v2n-kpi-tile">
          <span class="v2n-muted">Tokens totaux</span>
          <strong>${formatNumber(usage.total_tokens)}</strong>
          <small class="v2n-muted">${formatNumber(usage.total_prompt_tokens)} in / ${formatNumber(usage.total_completion_tokens)} out</small>
        </div>
        <div class="v2n-kpi-tile">
          <span class="v2n-muted">Bascules Backup</span>
          <strong>${formatNumber(usage.total_failovers)}</strong>
        </div>
        <div class="v2n-kpi-tile">
          <span class="v2n-muted">Quotas 429</span>
          <strong>${formatNumber(usage.total_rate_limits)}</strong>
        </div>
      </div>

      ${
        usage.by_model.length > 0
          ? `<div class="v2n-stack">${usage.by_model.map((m) => renderUsageRow(m, maxTokens, maxRequests)).join('')}</div>`
          : '<p class="v2n-muted">Aucune consommation enregistrée pour le moment. Lance un nettoyage IA, une transcription Whisper ou une question Assistant pour voir le détail par modèle.</p>'
      }
    </section>
  `;
}

export function renderSettingsView(state: SettingsViewState): string {
  const usageBlock = renderLlmUsageSection(state);

  if (!state.config) {
    return `
      <div class="v2n-stack">
        ${usageBlock}
        <section class="v2n-card v2n-stack">
          <h2 class="v2n-h2">Configuration de l'application</h2>
          ${
            state.configError
              ? `<ds-alert type="error" heading="Impossible de charger la configuration">${escapeHtml(state.configError)}</ds-alert>`
              : '<p class="v2n-muted">Chargement des paramètres en cours…</p>'
          }
          <div>
            <button id="v2n-reload-config" type="button" class="v2n-icon-btn v2n-icon-btn--primary">
              <ds-icon type="arrows-cw"></ds-icon>
              <span>Recharger les paramètres</span>
            </button>
          </div>
        </section>
      </div>
    `;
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
    <div class="v2n-stack">
      ${usageBlock}

      <form id="v2n-settings-form" class="v2n-stack">
        <section class="v2n-card v2n-stack">
          <h2 class="v2n-h2">${state.isDesktop ? 'FreeLLMAPI — Instance Primaire (Locale sur ce PC)' : 'FreeLLMAPI — Instance Primaire (Locale)'}</h2>
          <p class="v2n-muted">
            Optionnel : l'application fonctionne entièrement hors-ligne sans FreeLLMAPI (enregistrement audio, notes Markdown, historique Git).
          </p>
          <label class="v2n-checkbox-row">
            <input type="checkbox" name="primary_enabled" ${cfg.llm.primary_local.enabled ? 'checked' : ''} />
            <span>Activer l'instance locale</span>
          </label>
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

          <hr class="v2n-divider" />

          <h2 class="v2n-h2">FreeLLMAPI — Instance Backup (Serveur distant)</h2>
          <label class="v2n-checkbox-row">
            <input type="checkbox" name="backup_enabled" ${backup.enabled ? 'checked' : ''} />
            <span>Basculer automatiquement si les tokens des modèles compétents locaux sont épuisés</span>
          </label>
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
                  ${renderDiagnostic('Instance Primaire (Local)', state.probeReport.primary)}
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
          <h2 class="v2n-h2">Commandes vocales &amp; langue Whisper</h2>
          <div class="v2n-grid-2">
            <ds-field label="Mot de réveil">
              <input name="wake_word" type="text" value="${escapeHtml(cfg.voice.wake_word)}" required />
            </ds-field>
            <ds-field label="Langue (fr, en…)">
              <input name="language" type="text" value="${escapeHtml(cfg.voice.language)}" required />
            </ds-field>
          </div>
        </section>

        <section class="v2n-card v2n-stack">
          <h2 class="v2n-h2">Dépôt Git Markdown &amp; Synchronisation</h2>
          <div class="v2n-path-row">
            <ds-field label="Chemin local du vault">
              <input id="v2n-vault-path-input" name="vault_path" type="text" value="${escapeHtml(cfg.vault_path)}" required />
            </ds-field>
            ${
              state.isDesktop
                ? `
                  <div class="v2n-actions-row">
                    <button id="v2n-pick-vault-folder" type="button" class="v2n-icon-btn">
                      <ds-icon type="folder"></ds-icon>
                      <span>Parcourir…</span>
                    </button>
                    <button id="v2n-open-vault-explorer" type="button" class="v2n-icon-btn">
                      <ds-icon type="folder-open"></ds-icon>
                      <span>Ouvrir</span>
                    </button>
                  </div>
                `
                : ''
            }
          </div>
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

          <details class="v2n-details">
            <summary>Backup optionnel 1 : FTP (working tree Markdown hors .git/)</summary>
            <div class="v2n-stack" style="margin-top:0.65rem">
              <label class="v2n-checkbox-row">
                <input type="checkbox" name="ftp_enabled" ${ftpTarget?.enabled ? 'checked' : ''} />
                <span>Activer le backup FTP</span>
              </label>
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
          </details>

          <details class="v2n-details">
            <summary>Backup optionnel 2 : Google Drive (working tree Markdown hors .git/)</summary>
            <div class="v2n-stack" style="margin-top:0.65rem">
              <label class="v2n-checkbox-row">
                <input type="checkbox" name="gdrive_enabled" ${gdriveTarget?.enabled ? 'checked' : ''} />
                <span>Activer le backup Google Drive</span>
              </label>
              <div class="v2n-grid-2">
                <ds-field label="ID du dossier Google Drive">
                  <input name="gdrive_folder" type="text" value="${escapeHtml(gdriveTarget?.endpoint ?? '')}" placeholder="1A2b3C..." />
                </ds-field>
                <ds-field label="Jeton OAuth2 Drive">
                  <input name="gdrive_token" type="password" value="${escapeHtml(gdriveTarget?.secret ?? '')}" autocomplete="off" />
                </ds-field>
              </div>
            </div>
          </details>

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
        </section>

        ${
          state.isDesktop
            ? `
              <section class="v2n-card v2n-stack">
                <h2 class="v2n-h2">Windows &amp; Raccourcis Desktop</h2>
                <label class="v2n-checkbox-row">
                  <input type="checkbox" name="minimize_to_tray" ${(cfg.desktop?.minimize_to_tray ?? true) ? 'checked' : ''} />
                  <span>Réduire dans la zone de notification (tray) au lieu de quitter à la fermeture de la fenêtre</span>
                </label>
                <p class="v2n-muted">
                  <strong>Raccourci global :</strong> <code>Ctrl + Shift + Espace</code> démarre ou arrête l'enregistrement depuis n'importe quelle application Windows.
                  <br />
                  <strong>Zone de notification :</strong> clic gauche pour rouvrir la fenêtre, clic droit pour lancer une dictée, ouvrir le vault ou quitter.
                </p>
              </section>
            `
            : `
              <section class="v2n-card v2n-stack">
                <h2 class="v2n-h2">Raccourcis matériels Android</h2>
                <p class="v2n-muted">
                  Assistant par défaut (appui long Power), double appui Power
                  (<code>com.jezoock.voice2notes.ACTION_TOGGLE_RECORDING</code>), tuile Paramètres rapides et widget 1×1.
                </p>
                <div class="v2n-actions-row">
                  <button type="button" class="v2n-icon-btn" data-shortcut-target="assistant">
                    <span>Assistant par défaut (Power)</span>
                  </button>
                  <button type="button" class="v2n-icon-btn" data-shortcut-target="app_details">
                    <span>Permissions app</span>
                  </button>
                </div>
              </section>
            `
        }

        <div class="v2n-actions-row">
          <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary" ${state.saving ? 'disabled' : ''}>
            <ds-icon type="ok"></ds-icon>
            <span>${state.saving ? 'Enregistrement…' : 'Enregistrer les paramètres'}</span>
          </button>
        </div>
      </form>
    </div>
  `;
}

export function bindSettingsEvents(
  container: HTMLElement,
  state: SettingsViewState,
  handlers: SettingsHandlers,
): void {
  container.querySelector<HTMLButtonElement>('#v2n-reload-config')?.addEventListener('click', () => {
    handlers.onReloadConfig();
  });

  container.querySelector<HTMLButtonElement>('#v2n-refresh-usage')?.addEventListener('click', () => {
    handlers.onRefreshUsage();
  });

  container.querySelector<HTMLButtonElement>('#v2n-reset-usage')?.addEventListener('click', () => {
    handlers.onResetUsage();
  });

  container.querySelector<HTMLButtonElement>('#v2n-probe-llm')?.addEventListener('click', () => {
    handlers.onProbe();
  });

  container.querySelector<HTMLButtonElement>('#v2n-sync-now')?.addEventListener('click', () => {
    handlers.onSyncNow();
  });

  container.querySelector<HTMLButtonElement>('#v2n-pick-vault-folder')?.addEventListener('click', () => {
    handlers.onPickVaultFolder();
  });

  container.querySelector<HTMLButtonElement>('#v2n-open-vault-explorer')?.addEventListener('click', () => {
    handlers.onOpenVaultFolder();
  });

  container.querySelectorAll<HTMLButtonElement>('[data-shortcut-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.shortcutTarget as 'assistant' | 'app_details' | undefined;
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
      const el = form.querySelector<HTMLInputElement>(`[name="${name}"]`);
      return Boolean(el?.checked);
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
      desktop: {
        minimize_to_tray: state.isDesktop
          ? isChecked('minimize_to_tray')
          : (state.config.desktop?.minimize_to_tray ?? true),
      },
    };

    handlers.onSave(updated);
  });
}
