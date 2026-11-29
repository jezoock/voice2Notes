import type {
  AppConfig,
  BackupTargetConfig,
  ExternalLlmSource,
  InstanceDiagnostic,
  LlmProbeReport,
  LlmUsageSummary,
  ModelUsageStats,
  MultiSyncReport,
} from '../types';
import { escapeHtml } from '../utils/html';

export interface ExternalSourcePreset {
  key: string;
  label: string;
  name: string;
  base_url: string;
  model_override: string;
}

export const EXTERNAL_SOURCE_PRESETS: ExternalSourcePreset[] = [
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

export interface SettingsViewState {
  config: AppConfig | null;
  configError: string | null;
  llmUsage: LlmUsageSummary | null;
  probeReport: LlmProbeReport | null;
  singleProbes: Record<string, InstanceDiagnostic>;
  probingSourceId: string | null;
  probing: boolean;
  saving: boolean;
  syncing: boolean;
  lastSyncReport: MultiSyncReport | null;
  isDesktop: boolean;
}

export interface SettingsHandlers {
  onSave: (config: AppConfig) => void;
  onDraftChange: (config: AppConfig) => void;
  onReloadConfig: () => void;
  onProbe: (draft: AppConfig) => void;
  onProbeSingleSource: (source: ExternalLlmSource, draft: AppConfig) => void;
  onAddExternalSource: (preset: ExternalSourcePreset, draft: AppConfig) => void;
  onRemoveExternalSource: (id: string, draft: AppConfig) => void;
  onMoveExternalSource: (id: string, delta: -1 | 1, draft: AppConfig) => void;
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
    ? `OK — ${diag.competent_ready_models.length} modèle(s) prêt(s) : ${diag.competent_ready_models.slice(0, 4).join(', ')}`
    : diag.error
      ? `Échec : ${diag.error}`
      : `Joignable (${diag.total_ready_models} modèle(s)), mais aucun modèle ne correspond aux motifs compétents configurés.`;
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
      ? '<ds-badge type="warning">Externe / Backup</ds-badge>'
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
            Suivi cumulé par modèle et par source (Local vs Externe/Backup).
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
          <span class="v2n-muted">Bascules secours</span>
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

function renderExternalSourceCard(
  src: ExternalLlmSource,
  index: number,
  total: number,
  diag: InstanceDiagnostic | undefined,
  probingThis: boolean,
): string {
  return `
    <div class="v2n-subform v2n-ext-source" data-ext-source-id="${escapeHtml(src.id)}">
      <div class="v2n-list-header">
        <div class="v2n-actions-row">
          <ds-badge type="info">#${index + 1}</ds-badge>
          <label class="v2n-checkbox-row">
            <input type="checkbox" data-ext-field="enabled" ${src.enabled ? 'checked' : ''} />
            <strong>${escapeHtml(src.name || 'Source externe')}</strong>
          </label>
        </div>
        <div class="v2n-actions-row">
          <button
            type="button"
            class="v2n-icon-btn"
            data-ext-probe="${escapeHtml(src.id)}"
            ${probingThis ? 'disabled' : ''}
            title="Tester cette source"
          >
            <ds-icon type="arrows-cw"></ds-icon>
            <span>${probingThis ? 'Test…' : 'Tester'}</span>
          </button>
          <button
            type="button"
            class="v2n-icon-btn"
            data-ext-move="${escapeHtml(src.id)}"
            data-ext-dir="-1"
            ${index === 0 ? 'disabled' : ''}
            aria-label="Monter la priorité"
            title="Monter la priorité"
          >
            <ds-icon type="up"></ds-icon>
          </button>
          <button
            type="button"
            class="v2n-icon-btn"
            data-ext-move="${escapeHtml(src.id)}"
            data-ext-dir="1"
            ${index === total - 1 ? 'disabled' : ''}
            aria-label="Descendre la priorité"
            title="Descendre la priorité"
          >
            <ds-icon type="down"></ds-icon>
          </button>
          <button
            type="button"
            class="v2n-icon-btn v2n-icon-btn--danger"
            data-ext-remove="${escapeHtml(src.id)}"
            aria-label="Supprimer cette source"
            title="Supprimer"
          >
            <ds-icon type="trash"></ds-icon>
          </button>
        </div>
      </div>

      <div class="v2n-grid-2">
        <ds-field label="Nom de la source">
          <input type="text" data-ext-field="name" value="${escapeHtml(src.name)}" placeholder="Ex : Groq / FreeLLMAPI maison" required />
        </ds-field>
        <ds-field label="URL API (/v1)">
          <input type="url" data-ext-field="base_url" value="${escapeHtml(src.base_url)}" placeholder="https://api.groq.com/openai/v1" required />
        </ds-field>
      </div>

      <div class="v2n-grid-2">
        <ds-field label="Clé API">
          <input type="password" data-ext-field="api_key" value="${escapeHtml(src.api_key)}" autocomplete="off" placeholder="sk-... / gsk_..." />
        </ds-field>
        <ds-field label="Modèle forcé (optionnel, ex: llama-3.3-70b-versatile)">
          <input type="text" data-ext-field="model_override" value="${escapeHtml(src.model_override ?? '')}" placeholder="Vide = stratégie globale (auto:smart)" />
        </ds-field>
      </div>

      <div class="v2n-grid-2">
        <ds-field label="Timeout (ms)">
          <input type="number" min="1000" max="60000" step="500" data-ext-field="timeout_ms" value="${src.timeout_ms || 8000}" />
        </ds-field>
      </div>

      ${diag ? renderDiagnostic(`Diagnostic — ${src.name || src.base_url}`, diag) : ''}
    </div>
  `;
}

export function renderSettingsView(state: SettingsViewState): string {
  const usageBlock = renderLlmUsageSection(state);

  if (!state.config) {
    return `
      <div class="v2n-stack">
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
        ${usageBlock}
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
  const externalSources = cfg.llm.external_sources ?? [];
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
      <form id="v2n-settings-form" class="v2n-stack">
        <section class="v2n-card v2n-stack">
          <div class="v2n-list-header">
            <div>
              <h2 class="v2n-h2">Dépôt Git de stockage (Local &amp; Remote)</h2>
              <p class="v2n-muted">
                Toutes tes notes Markdown et tes enregistrements sont versionnés en Git dans le dossier ci-dessous et synchronisables avec ton dépôt distant (GitHub, GitLab, Gitea…).
              </p>
            </div>
            <ds-badge type="${gitRemote.remote_url ? 'success' : 'neutral'}">
              ${gitRemote.remote_url ? 'Remote configuré' : 'Local uniquement'}
            </ds-badge>
          </div>

          <div class="v2n-path-row">
            <ds-field label="Dossier local du dépôt Git (vault)">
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

          <ds-field label="URL du dépôt Git distant (HTTPS ou SSH)">
            <input
              name="git_remote_url"
              type="text"
              value="${escapeHtml(gitRemote.remote_url)}"
              placeholder="https://github.com/utilisateur/mes-notes.git"
            />
          </ds-field>

          <div class="v2n-grid-2">
            <ds-field label="Branche distante">
              <input name="git_remote_branch" type="text" value="${escapeHtml(gitRemote.branch)}" placeholder="main" />
            </ds-field>
            <ds-field label="Token d'accès HTTPS (PAT GitHub / GitLab)">
              <input name="git_remote_token" type="password" value="${escapeHtml(gitRemote.auth_token ?? '')}" autocomplete="off" placeholder="ghp_... (optionnel si dépôt public ou SSH)" />
            </ds-field>
          </div>

          <label class="v2n-checkbox-row">
            <input type="checkbox" name="git_auto_push" ${gitRemote.auto_push ? 'checked' : ''} />
            <span>Pousser automatiquement vers le dépôt distant lors des synchronisations</span>
          </label>

          <div class="v2n-grid-2">
            <ds-field label="Auteur Git (nom)">
              <input name="git_name" type="text" value="${escapeHtml(cfg.git_author.name)}" required />
            </ds-field>
            <ds-field label="Auteur Git (email)">
              <input name="git_email" type="email" value="${escapeHtml(cfg.git_author.email)}" required />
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
              <span>${state.syncing ? 'Synchronisation…' : 'Synchroniser le dépôt maintenant'}</span>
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

        <section class="v2n-card v2n-stack">
          <div class="v2n-list-header">
            <div>
              <h2 class="v2n-h2">FreeLLMAPI — Instance Locale (ce PC)</h2>
              <p class="v2n-muted">
                Routeur local compatible OpenAI : installe l'app FreeLLMAPI Desktop Windows (port <code>31415</code>) ou Docker (port <code>3001</code>), ou désactive-le pour n'utiliser que des sources externes ci-dessous.
              </p>
            </div>
          </div>

          <div class="v2n-actions-row">
            <label class="v2n-checkbox-row">
              <input type="checkbox" name="primary_enabled" ${cfg.llm.primary_local.enabled ? 'checked' : ''} />
              <span>Activer l'instance locale</span>
            </label>
            <button type="button" class="v2n-chip" data-fill-local-url="http://127.0.0.1:31415/v1">
              Port Desktop Windows (31415)
            </button>
            <button type="button" class="v2n-chip" data-fill-local-url="http://127.0.0.1:3001/v1">
              Port Docker (3001)
            </button>
          </div>

          <div class="v2n-grid-2">
            <ds-field label="URL locale (/v1)">
              <input id="v2n-primary-url-input" name="primary_url" type="url" value="${escapeHtml(cfg.llm.primary_local.base_url)}" required />
            </ds-field>
            <ds-field label="Clé API unifiée (locale)">
              <input name="primary_key" type="password" value="${escapeHtml(cfg.llm.primary_local.api_key)}" autocomplete="off" placeholder="Clé affichée dans le tray FreeLLMAPI" />
            </ds-field>
          </div>

          <div class="v2n-grid-2">
            <ds-field label="Stratégie / modèle par défaut">
              <input name="agent_model" type="text" value="${escapeHtml(cfg.agent.model)}" />
            </ds-field>
            <ds-field label="Cooldown failover (secondes)">
              <input name="cooldown_secs" type="number" min="5" max="3600" value="${cfg.llm.primary_cooldown_secs}" />
            </ds-field>
          </div>

          <ds-field label="Modèles compétents attendus (optionnel, séparés par virgule)">
            <input
              name="competent_patterns"
              type="text"
              value="${escapeHtml(cfg.llm.competency.preferred_model_patterns.join(', '))}"
              placeholder="Vide = tout modèle prêt convient (ex: gemini, llama-3.3-70b, qwen)"
            />
          </ds-field>

          <hr class="v2n-divider" />

          <div class="v2n-list-header">
            <div>
              <h2 class="v2n-h2">Sources FreeLLMAPI &amp; Fournisseurs Externes (${externalSources.length})</h2>
              <p class="v2n-muted">
                Chaque source externe est testée et interrogée dans l'ordre de priorité si l'instance locale est absente ou saturée (HTTP 429). Tu peux connecter un FreeLLMAPI distant ou directement Groq, OpenRouter, Gemini, Mistral, Ollama…
              </p>
            </div>
          </div>

          <div class="v2n-chip-row" aria-label="Ajouter une source externe">
            ${EXTERNAL_SOURCE_PRESETS.map(
              (p) => `
                <button type="button" class="v2n-chip" data-add-preset="${escapeHtml(p.key)}">
                  ${escapeHtml(p.label)}
                </button>
              `,
            ).join('')}
          </div>

          ${
            externalSources.length > 0
              ? `
                <div class="v2n-stack">
                  ${externalSources
                    .map((src, idx) => {
                      const diag =
                        state.singleProbes[src.id] ??
                        state.probeReport?.externals.find((e) => e.id === src.id)?.diagnostic;
                      return renderExternalSourceCard(
                        src,
                        idx,
                        externalSources.length,
                        diag,
                        state.probingSourceId === src.id,
                      );
                    })
                    .join('')}
                </div>
              `
              : '<p class="v2n-muted">Aucune source externe configurée. Clique sur un des boutons ci-dessus pour ajouter un FreeLLMAPI distant ou un fournisseur direct (Groq, OpenRouter, Gemini, Mistral…).</p>'
          }

          <details class="v2n-details">
            <summary>Serveur Backup dédié (compatibilité avancée)</summary>
            <div class="v2n-stack" style="margin-top:0.65rem">
              <label class="v2n-checkbox-row">
                <input type="checkbox" name="backup_enabled" ${backup.enabled ? 'checked' : ''} />
                <span>Activer le serveur backup dédié</span>
              </label>
              <div class="v2n-grid-2">
                <ds-field label="URL serveur backup (HTTPS / Tailscale)">
                  <input name="backup_url" type="url" value="${escapeHtml(backup.base_url)}" placeholder="https://freellm.mon-serveur.ts.net/v1" />
                </ds-field>
                <ds-field label="Clé API backup">
                  <input name="backup_key" type="password" value="${escapeHtml(backup.api_key)}" autocomplete="off" />
                </ds-field>
              </div>
            </div>
          </details>

          <div class="v2n-actions-row">
            <button id="v2n-probe-llm" type="button" class="v2n-icon-btn v2n-icon-btn--primary" ${state.probing ? 'disabled' : ''}>
              <ds-icon type="arrows-cw"></ds-icon>
              <span>${state.probing ? 'Test de toutes les sources…' : 'Tester toutes les sources LLM'}</span>
            </button>
          </div>

          ${
            state.probeReport
              ? `
                <div class="v2n-stack">
                  ${renderDiagnostic('Instance Locale', state.probeReport.primary)}
                  ${
                    state.probeReport.backup
                      ? renderDiagnostic('Serveur Backup', state.probeReport.backup)
                      : ''
                  }
                  ${state.probeReport.externals
                    .map((ext) => renderDiagnostic(`Externe : ${ext.name}`, ext.diagnostic))
                    .join('')}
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
            <span>${state.saving ? 'Enregistrement…' : 'Enregistrer tous les paramètres'}</span>
          </button>
        </div>
      </form>

      ${usageBlock}
    </div>
  `;
}

function collectConfigFromForm(
  form: HTMLFormElement,
  baseConfig: AppConfig,
  isDesktop: boolean,
): AppConfig {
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

  const externalSources: ExternalLlmSource[] = [];
  form.querySelectorAll<HTMLElement>('[data-ext-source-id]').forEach((card) => {
    const id = card.dataset.extSourceId || `ext-${Date.now()}`;
    const name =
      card.querySelector<HTMLInputElement>('[data-ext-field="name"]')?.value.trim() ?? '';
    const base_url =
      card.querySelector<HTMLInputElement>('[data-ext-field="base_url"]')?.value.trim() ?? '';
    const api_key =
      card.querySelector<HTMLInputElement>('[data-ext-field="api_key"]')?.value.trim() ?? '';
    const modelRaw =
      card.querySelector<HTMLInputElement>('[data-ext-field="model_override"]')?.value.trim() ?? '';
    const enabled = Boolean(
      card.querySelector<HTMLInputElement>('[data-ext-field="enabled"]')?.checked,
    );
    const timeoutVal = Number(
      card.querySelector<HTMLInputElement>('[data-ext-field="timeout_ms"]')?.value ?? '8000',
    );
    externalSources.push({
      id,
      name: name || 'Source externe',
      base_url,
      api_key,
      model_override: modelRaw || null,
      enabled,
      timeout_ms: Math.max(1000, Number.isFinite(timeoutVal) ? timeoutVal : 8000),
    });
  });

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

  return {
    ...structuredClone(baseConfig),
    vault_path: val('vault_path') || baseConfig.vault_path,
    git_author: {
      name: val('git_name') || 'voice2Notes',
      email: val('git_email') || 'voice2notes@local',
    },
    voice: {
      wake_word: val('wake_word') || 'Application',
      language: val('language') || 'fr',
    },
    agent: {
      ...baseConfig.agent,
      model: val('agent_model') || 'auto:smart',
    },
    llm: {
      primary_local: {
        ...baseConfig.llm.primary_local,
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
              timeout_ms: baseConfig.llm.backup_server?.timeout_ms ?? 6000,
            }
          : null,
      external_sources: externalSources,
      competency: {
        default_model: val('agent_model') || 'auto:smart',
        preferred_model_patterns: patterns,
        min_ready_models: baseConfig.llm.competency.min_ready_models,
      },
      primary_cooldown_secs: Math.max(5, Number(val('cooldown_secs')) || 60),
    },
    sync: {
      ...baseConfig.sync,
      git_remote: remoteUrl
        ? {
            remote_url: remoteUrl,
            branch: val('git_remote_branch') || 'main',
            auto_push: isChecked('git_auto_push'),
            auth_token: remoteToken || null,
          }
        : null,
      backup_targets: backupTargets,
    },
    desktop: {
      minimize_to_tray: isDesktop
        ? isChecked('minimize_to_tray')
        : (baseConfig.desktop?.minimize_to_tray ?? true),
    },
  };
}

export function bindSettingsEvents(
  container: HTMLElement,
  state: SettingsViewState,
  handlers: SettingsHandlers,
): void {
  const form = container.querySelector<HTMLFormElement>('#v2n-settings-form');
  const readDraft = (): AppConfig | null =>
    form && state.config ? collectConfigFromForm(form, state.config, state.isDesktop) : state.config;

  container.querySelector<HTMLButtonElement>('#v2n-reload-config')?.addEventListener('click', () => {
    handlers.onReloadConfig();
  });

  container.querySelector<HTMLButtonElement>('#v2n-refresh-usage')?.addEventListener('click', () => {
    handlers.onRefreshUsage();
  });

  container.querySelector<HTMLButtonElement>('#v2n-reset-usage')?.addEventListener('click', () => {
    handlers.onResetUsage();
  });

  container.querySelectorAll<HTMLButtonElement>('[data-fill-local-url]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.fillLocalUrl;
      const input = container.querySelector<HTMLInputElement>('#v2n-primary-url-input');
      if (url && input) {
        input.value = url;
        const draft = readDraft();
        if (draft) handlers.onDraftChange(draft);
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-add-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = EXTERNAL_SOURCE_PRESETS.find((p) => p.key === btn.dataset.addPreset);
      const draft = readDraft();
      if (preset && draft) {
        handlers.onAddExternalSource(preset, draft);
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-ext-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.extRemove;
      const draft = readDraft();
      if (id && draft) handlers.onRemoveExternalSource(id, draft);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-ext-move]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.extMove;
      const dir = btn.dataset.extDir === '-1' ? -1 : 1;
      const draft = readDraft();
      if (id && draft) handlers.onMoveExternalSource(id, dir, draft);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-ext-probe]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.extProbe;
      const draft = readDraft();
      const source = draft?.llm.external_sources?.find((s) => s.id === id);
      if (source && draft) handlers.onProbeSingleSource(source, draft);
    });
  });

  container.querySelector<HTMLButtonElement>('#v2n-probe-llm')?.addEventListener('click', () => {
    const draft = readDraft();
    if (draft) handlers.onProbe(draft);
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

  form?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const updated = readDraft();
    if (updated) handlers.onSave(updated);
  });
}
