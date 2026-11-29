import type {
  AssistantReply,
  SemanticIndexReport,
  SemanticSearchHit,
  WorkflowDefinition,
  WorkflowRunReport,
} from '../types';
import { escapeHtml } from '../utils/html';

export interface AssistantViewState {
  question: string;
  asking: boolean;
  autoSpeak: boolean;
  aiOffline: boolean;
  replies: Array<{ question: string; reply: AssistantReply }>;
  semanticQuery: string;
  semanticHits: SemanticSearchHit[];
  semanticReport: SemanticIndexReport | null;
  reindexing: boolean;
  savedWorkflows: WorkflowDefinition[];
  templates: WorkflowDefinition[];
  runningWorkflowId: string | null;
  lastRunReport: WorkflowRunReport | null;
  creatingWorkflow: boolean;
}

export interface AssistantHandlers {
  onAsk: (question: string) => void;
  onToggleAutoSpeak: (enabled: boolean) => void;
  onSpeakText: (text: string) => void;
  onOpenNote: (relPath: string) => void;
  onOpenSettings: () => void;
  onSemanticReindex: () => void;
  onSemanticSearch: (query: string) => void;
  onInstallTemplate: (wf: WorkflowDefinition) => void;
  onToggleWorkflow: (wf: WorkflowDefinition) => void;
  onDeleteWorkflow: (id: string) => void;
  onRunWorkflow: (id: string) => void;
  onToggleCreateWorkflow: (open: boolean) => void;
  onCreateSimpleWorkflow: (payload: {
    name: string;
    triggerPhrase: string;
    webhookUrl: string;
    prompt: string;
  }) => void;
}

export function renderAssistantView(state: AssistantViewState): string {
  return `
    ${
      state.aiOffline
        ? `
          <section class="v2n-card v2n-stack">
            <ds-alert type="info" heading="FreeLLMAPI non connecté">
              L'assistant IA et la recherche sémantique nécessitent une instance FreeLLMAPI active (locale ou serveur backup).
            </ds-alert>
            <div class="v2n-actions-row">
              <button type="button" class="v2n-icon-btn" data-open-settings>
                <ds-icon type="cog"></ds-icon>
                <span>Configurer FreeLLMAPI</span>
              </button>
            </div>
          </section>
        `
        : ''
    }

    <section class="v2n-card v2n-stack">
      <div class="v2n-list-header">
        <h2 class="v2n-h2">Assistant sur le dépôt Git</h2>
        <div class="v2n-toggle-label">
          <span>Lecture vocale (TTS)</span>
          <ds-toggle type="switch" name="auto_speak" ${state.autoSpeak ? 'checked' : ''}>
            Lecture vocale (TTS)
          </ds-toggle>
        </div>
      </div>

      <form id="v2n-assistant-form" class="v2n-inline-form">
        <ds-field label="Interroger mes notes ou déclencher un workflow">
          <input
            id="v2n-assistant-input"
            type="text"
            value="${escapeHtml(state.question)}"
            placeholder="Ex : Résume mes tâches en cours / Qu'ai-je noté dans Theme-A ?"
            autocomplete="off"
          />
        </ds-field>
        <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary" ${state.asking ? 'disabled' : ''}>
          <ds-icon type="chat"></ds-icon>
          <span>${state.asking ? 'Réflexion…' : 'Demander'}</span>
        </button>
      </form>

      ${state.asking ? '<ds-loader label="Interrogation du dépôt Git via FreeLLMAPI" show-label></ds-loader>' : ''}

      ${
        state.replies.length > 0
          ? `
            <div class="v2n-stack">
              ${state.replies
                .slice()
                .reverse()
                .map(
                  (item) => `
                    <article class="v2n-subform">
                      <div class="v2n-muted"><strong>Vous :</strong> ${escapeHtml(item.question)}</div>
                      <div>${escapeHtml(item.reply.answer_text).replaceAll('\n', '<br />')}</div>
                      <div class="v2n-meta-row v2n-meta-row--left">
                        ${
                          item.reply.triggered_workflow_id
                            ? `<ds-badge type="info">Workflow : ${escapeHtml(item.reply.triggered_workflow_id)}</ds-badge>`
                            : ''
                        }
                        ${
                          item.reply.source_endpoint
                            ? `<ds-badge type="${item.reply.source_endpoint === 'backup_server' ? 'warning' : 'success'}">${
                                item.reply.source_endpoint === 'backup_server' ? 'Backup' : 'Local'
                              }${item.reply.routed_via ? ` · ${escapeHtml(item.reply.routed_via)}` : ''}</ds-badge>`
                            : ''
                        }
                        <button type="button" class="v2n-chip" data-speak="${escapeHtml(item.reply.spoken_summary)}">
                          Lire (TTS)
                        </button>
                      </div>
                      ${
                        item.reply.referenced_paths.length > 0
                          ? `
                            <div class="v2n-chip-row">
                              ${item.reply.referenced_paths
                                .map(
                                  (p) =>
                                    `<button type="button" class="v2n-chip" data-open-ref="${escapeHtml(p)}">${escapeHtml(p)}</button>`,
                                )
                                .join('')}
                            </div>
                          `
                          : ''
                      }
                    </article>
                  `,
                )
                .join('')}
            </div>
          `
          : '<p class="v2n-muted">Pose une question en langage naturel sur tes notes Markdown ou prononce un déclencheur de workflow.</p>'
      }
    </section>

    <section class="v2n-card v2n-stack">
      <div class="v2n-list-header">
        <h2 class="v2n-h2">Moteur d'Automations Embarqué (Workflows DAG)</h2>
        <button id="v2n-toggle-new-wf" type="button" class="v2n-icon-btn v2n-icon-btn--primary">
          <ds-icon type="plus"></ds-icon>
          <span>${state.creatingWorkflow ? 'Fermer' : 'Nouveau workflow'}</span>
        </button>
      </div>

      ${
        state.creatingWorkflow
          ? `
            <form id="v2n-create-wf-form" class="v2n-subform">
              <ds-field label="Nom du workflow">
                <input name="wf_name" type="text" placeholder="Ex : Synthèse projet Alpha" required />
              </ds-field>
              <ds-field label="Phrase vocale déclencheur (optionnel)">
                <input name="wf_trigger" type="text" placeholder="Ex : briefing alpha" />
              </ds-field>
              <ds-field label="Consigne LLM (utilise {{tasks.output}} ou {{trigger.input}})">
                <textarea name="wf_prompt" rows="3" required>Résume mes tâches prioritaires : {{tasks.output}}</textarea>
              </ds-field>
              <ds-field label="URL Webhook HTTP optionnel (Home Assistant / serveur externe)">
                <input name="wf_webhook" type="url" placeholder="https://mon-serveur/webhook" />
              </ds-field>
              <div class="v2n-actions-row">
                <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary">Enregistrer dans le dépôt Git</button>
              </div>
            </form>
          `
          : ''
      }

      ${
        state.savedWorkflows.length > 0
          ? `
            <div class="v2n-stack">
              ${state.savedWorkflows
                .map(
                  (wf) => `
                    <div class="v2n-entry-row">
                      <div>
                        <strong>${escapeHtml(wf.name)}</strong>
                        <div class="v2n-muted">
                          ${
                            wf.trigger.type === 'voice_command'
                              ? `Voix : « ${escapeHtml(wf.trigger.phrase_pattern)} »`
                              : wf.trigger.type === 'note_created'
                                ? 'À la création de note'
                                : 'Déclenchement manuel'
                          } · ${wf.steps.length} étape(s)
                        </div>
                      </div>
                      <div class="v2n-actions-row">
                        <ds-badge type="${wf.enabled ? 'success' : 'neutral'}">${wf.enabled ? 'Actif' : 'Inactif'}</ds-badge>
                        <button type="button" class="v2n-icon-btn" data-run-wf="${escapeHtml(wf.id)}" ${state.runningWorkflowId === wf.id ? 'disabled' : ''}>
                          <ds-icon type="play"></ds-icon>
                          <span>Exécuter</span>
                        </button>
                        <button type="button" class="v2n-icon-btn" data-toggle-wf="${escapeHtml(wf.id)}">
                          <span>${wf.enabled ? 'Pause' : 'Activer'}</span>
                        </button>
                        <button type="button" class="v2n-icon-btn v2n-icon-btn--danger" data-delete-wf="${escapeHtml(wf.id)}" aria-label="Supprimer ${escapeHtml(wf.name)}">
                          <ds-icon type="trash"></ds-icon>
                        </button>
                      </div>
                    </div>
                  `,
                )
                .join('')}
            </div>
          `
          : '<p class="v2n-muted">Aucun workflow enregistré dans <code>.voice2notes/workflows/</code>. Installe un modèle ci-dessous ou crée le tien.</p>'
      }

      ${
        state.lastRunReport
          ? `
            <ds-alert type="${state.lastRunReport.succeeded ? 'success' : 'error'}" heading="Exécution : ${escapeHtml(state.lastRunReport.workflow_name)}">
              ${
                state.lastRunReport.succeeded
                  ? escapeHtml(
                      state.lastRunReport.steps
                        .map((s) => `[${s.step_id}] ${s.output}`)
                        .join(' | '),
                    )
                  : escapeHtml(state.lastRunReport.error ?? 'Erreur inconnue')
              }
            </ds-alert>
          `
          : ''
      }

      <ds-panel type="collapsible">
        <span slot="title">Modèles prêts à l'emploi (${state.templates.length})</span>
        <div class="v2n-stack">
          ${state.templates
            .map(
              (tpl) => `
                <div class="v2n-entry-row">
                  <div>
                    <strong>${escapeHtml(tpl.name)}</strong>
                    <div class="v2n-muted">${tpl.steps.length} étapes · versionné en JSON dans Git</div>
                  </div>
                  <button type="button" class="v2n-icon-btn" data-install-tpl="${escapeHtml(tpl.id)}">
                    <ds-icon type="plus"></ds-icon>
                    <span>Installer</span>
                  </button>
                </div>
              `,
            )
            .join('')}
        </div>
      </ds-panel>
    </section>

    <section class="v2n-card v2n-stack">
      <div class="v2n-list-header">
        <h2 class="v2n-h2">Recherche Sémantique (/v1/embeddings)</h2>
        <button id="v2n-semantic-reindex" type="button" class="v2n-icon-btn" ${state.reindexing ? 'disabled' : ''}>
          <ds-icon type="arrows-cw"></ds-icon>
          <span>${state.reindexing ? 'Indexation…' : 'Indexer le dépôt'}</span>
        </button>
      </div>
      ${
        state.semanticReport
          ? `<p class="v2n-muted">${state.semanticReport.total_indexed} note(s) indexée(s) (${state.semanticReport.updated_count} mise(s) à jour).</p>`
          : ''
      }
      <form id="v2n-semantic-form" class="v2n-inline-form">
        <ds-field label="Rechercher par sens">
          <input id="v2n-semantic-input" type="search" value="${escapeHtml(state.semanticQuery)}" placeholder="Idée proche, concept, sujet…" />
        </ds-field>
        <button type="submit" class="v2n-icon-btn">
          <ds-icon type="search"></ds-icon>
          <span>Explorer</span>
        </button>
      </form>
      ${
        state.semanticHits.length > 0
          ? `
            <div class="v2n-stack">
              ${state.semanticHits
                .map(
                  (hit) => `
                    <div class="v2n-entry-row">
                      <button type="button" class="v2n-entry-main" data-open-ref="${escapeHtml(hit.relative_path)}">
                        <ds-icon type="doc"></ds-icon>
                        <div>
                          <strong>${escapeHtml(hit.title)}</strong>
                          <div class="v2n-muted">${escapeHtml(hit.relative_path)} · ${escapeHtml(hit.snippet)}</div>
                        </div>
                      </button>
                      <ds-badge type="info">${Math.round(hit.similarity * 100)} %</ds-badge>
                    </div>
                  `,
                )
                .join('')}
            </div>
          `
          : ''
      }
    </section>
  `;
}

export function bindAssistantEvents(
  container: HTMLElement,
  state: AssistantViewState,
  handlers: AssistantHandlers,
): void {
  container.querySelectorAll<HTMLButtonElement>('[data-open-settings]').forEach((btn) => {
    btn.addEventListener('click', () => handlers.onOpenSettings());
  });

  container.querySelector<HTMLFormElement>('#v2n-assistant-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const q = container.querySelector<HTMLInputElement>('#v2n-assistant-input')?.value.trim() ?? '';
    if (q) handlers.onAsk(q);
  });

  const ttsToggle = container.querySelector<HTMLElement & { checked?: boolean }>(
    'ds-toggle[name="auto_speak"]',
  );
  ttsToggle?.addEventListener('toggle', () => {
    handlers.onToggleAutoSpeak(Boolean(ttsToggle.checked));
  });

  container.querySelectorAll<HTMLButtonElement>('[data-speak]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const txt = btn.dataset.speak;
      if (txt) handlers.onSpeakText(txt);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-open-ref]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const path = btn.dataset.openRef;
      if (path) handlers.onOpenNote(path);
    });
  });

  container
    .querySelector<HTMLButtonElement>('#v2n-toggle-new-wf')
    ?.addEventListener('click', () => handlers.onToggleCreateWorkflow(!state.creatingWorkflow));

  container.querySelector<HTMLFormElement>('#v2n-create-wf-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const name = String(fd.get('wf_name') ?? '').trim();
    const triggerPhrase = String(fd.get('wf_trigger') ?? '').trim();
    const prompt = String(fd.get('wf_prompt') ?? '').trim();
    const webhookUrl = String(fd.get('wf_webhook') ?? '').trim();
    if (name && prompt) {
      handlers.onCreateSimpleWorkflow({ name, triggerPhrase, webhookUrl, prompt });
    }
  });

  container.querySelectorAll<HTMLButtonElement>('[data-install-tpl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tpl = state.templates.find((t) => t.id === btn.dataset.installTpl);
      if (tpl) handlers.onInstallTemplate(tpl);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-run-wf]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.runWf;
      if (id) handlers.onRunWorkflow(id);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-toggle-wf]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const wf = state.savedWorkflows.find((w) => w.id === btn.dataset.toggleWf);
      if (wf) handlers.onToggleWorkflow({ ...wf, enabled: !wf.enabled });
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-delete-wf]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.deleteWf;
      if (id) handlers.onDeleteWorkflow(id);
    });
  });

  container
    .querySelector<HTMLButtonElement>('#v2n-semantic-reindex')
    ?.addEventListener('click', () => handlers.onSemanticReindex());

  container.querySelector<HTMLFormElement>('#v2n-semantic-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const q = container.querySelector<HTMLInputElement>('#v2n-semantic-input')?.value.trim() ?? '';
    if (q) handlers.onSemanticSearch(q);
  });
}
