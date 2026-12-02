import { Component, Method, State, h } from '@stencil/core';
import {
  assistantAsk,
  semanticReindex,
  semanticSearch,
  workflowDelete,
  workflowList,
  workflowRun,
  workflowSave,
} from '../../services/tauri-bridge';
import { speakText } from '../../services/voice-native';
import {
  confirmAction,
  getStoreState,
  isAiOffline,
  showToast,
  subscribeStore,
  type SharedAppState,
} from '../../state/app-store';
import type {
  AssistantReply,
  SemanticIndexReport,
  SemanticSearchHit,
  WorkflowDefinition,
  WorkflowRunReport,
} from '../../types';

@Component({
  tag: 'v2n-assistant',
  shadow: false,
})
export class V2nAssistant {
  @State() shared: SharedAppState = getStoreState();
  @State() question = '';
  @State() asking = false;
  @State() autoSpeak = true;
  @State() replies: Array<{ question: string; reply: AssistantReply }> = [];

  @State() savedWorkflows: WorkflowDefinition[] = [];
  @State() templates: WorkflowDefinition[] = [];
  @State() runningWorkflowId: string | null = null;
  @State() lastRunReport: WorkflowRunReport | null = null;
  @State() creatingWorkflow = false;
  @State() wfName = '';
  @State() wfTrigger = '';
  @State() wfPrompt = 'Résume mes tâches prioritaires : {{tasks.output}}';
  @State() wfWebhook = '';

  @State() semanticQuery = '';
  @State() semanticHits: SemanticSearchHit[] = [];
  @State() semanticReport: SemanticIndexReport | null = null;
  @State() reindexing = false;

  private unsubscribe?: () => void;

  connectedCallback(): void {
    void this.loadWorkflows();
    this.unsubscribe = subscribeStore((s) => {
      this.shared = { ...s };
    });
  }

  disconnectedCallback(): void {
    this.unsubscribe?.();
  }

  // ==========================================================================
  // Actions invocables via <ds-trigger target="#v2n-assistant" action="...">
  // ==========================================================================

  @Method()
  async submitQuestion(): Promise<void> {
    await this.handleAsk();
  }

  @Method()
  async speakReply(index: number): Promise<void> {
    const item = this.replies[index];
    if (!item) return;
    await speakText(item.reply.spoken_summary, this.shared.config?.voice.language ?? 'fr');
  }

  @Method()
  async toggleCreateWorkflow(): Promise<void> {
    this.creatingWorkflow = !this.creatingWorkflow;
  }

  @Method()
  async saveNewWorkflow(): Promise<void> {
    await this.handleCreateWorkflow();
  }

  @Method()
  async runWorkflow(id: string): Promise<void> {
    await this.handleRunWorkflow(id);
  }

  @Method()
  async toggleWorkflowEnabled(id: string): Promise<void> {
    const wf = this.savedWorkflows.find((w) => w.id === id);
    if (!wf) return;
    try {
      await workflowSave({ ...wf, enabled: !wf.enabled });
      await this.loadWorkflows();
      showToast(`Workflow ${!wf.enabled ? 'activé' : 'mis en pause'}`);
    } catch (err) {
      showToast(`Erreur : ${String(err)}`, 'error');
    }
  }

  @Method()
  async deleteWorkflow(id: string): Promise<void> {
    const wf = this.savedWorkflows.find((w) => w.id === id);
    if (!wf) return;
    await this.handleDeleteWorkflow(wf);
  }

  @Method()
  async installTemplate(templateId: string): Promise<void> {
    const tpl = this.templates.find((t) => t.id === templateId);
    if (!tpl) return;
    try {
      await workflowSave(tpl);
      await this.loadWorkflows();
      showToast(`Workflow « ${tpl.name} » installé`, 'success');
    } catch (err) {
      showToast(`Erreur installation : ${String(err)}`, 'error');
    }
  }

  @Method()
  async reindexSemantic(): Promise<void> {
    if (this.reindexing) return;
    this.reindexing = true;
    try {
      const report = await semanticReindex();
      this.semanticReport = report;
      showToast(`Index sémantique à jour (${report.total_indexed} note(s))`, 'success');
    } catch (err) {
      showToast(`Erreur embeddings : ${String(err)}`, 'error');
    } finally {
      this.reindexing = false;
    }
  }

  @Method()
  async runSemanticSearch(): Promise<void> {
    const q = this.semanticQuery.trim();
    if (!q) return;
    try {
      this.semanticHits = await semanticSearch(q, 8);
    } catch (err) {
      showToast(`Erreur recherche sémantique : ${String(err)}`, 'error');
    }
  }

  private async loadWorkflows(): Promise<void> {
    try {
      const catalog = await workflowList();
      this.savedWorkflows = catalog.saved;
      this.templates = catalog.templates;
    } catch (err) {
      showToast(`Erreur workflows : ${String(err)}`, 'error');
    }
  }

  private async handleAsk(ev?: Event): Promise<void> {
    ev?.preventDefault();
    const q = this.question.trim();
    if (!q || this.asking) return;
    this.question = '';
    this.asking = true;
    try {
      const reply = await assistantAsk(q);
      this.replies = [...this.replies, { question: q, reply }];
      if (this.autoSpeak) {
        void speakText(reply.spoken_summary, this.shared.config?.voice.language ?? 'fr');
      }
    } catch (err) {
      showToast(`Erreur assistant : ${String(err)}`, 'error');
    } finally {
      this.asking = false;
    }
  }

  private async handleCreateWorkflow(ev?: Event): Promise<void> {
    ev?.preventDefault();
    const name = this.wfName.trim();
    const prompt = this.wfPrompt.trim();
    if (!name || !prompt) {
      showToast('Renseigne le nom du workflow et la consigne LLM.', 'warning');
      return;
    }

    const id =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || `wf-${Date.now()}`;
    const steps: WorkflowDefinition['steps'] = [
      { id: 'tasks', depends_on: [], action: { kind: 'list_pending_tasks', theme_filter: null } },
      {
        id: 'llm',
        depends_on: ['tasks'],
        action: {
          kind: 'llm_prompt',
          model: this.shared.config?.agent.model ?? 'auto:smart',
          prompt_template: prompt,
        },
      },
      {
        id: 'speak',
        depends_on: ['llm'],
        action: { kind: 'speak_tts', text_template: '{{llm.output}}' },
      },
    ];
    if (this.wfWebhook.trim()) {
      steps.push({
        id: 'webhook',
        depends_on: ['llm'],
        action: {
          kind: 'http_webhook',
          url: this.wfWebhook.trim(),
          method: 'POST',
          body_template: '{"output":"{{llm.output}}"}',
        },
      });
    }
    const wf: WorkflowDefinition = {
      id,
      name,
      enabled: true,
      trigger: this.wfTrigger.trim()
        ? { type: 'voice_command', phrase_pattern: this.wfTrigger.trim() }
        : { type: 'manual' },
      steps,
    };

    try {
      await workflowSave(wf);
      this.creatingWorkflow = false;
      this.wfName = '';
      this.wfTrigger = '';
      this.wfWebhook = '';
      await this.loadWorkflows();
      showToast(`Workflow « ${name} » créé`, 'success');
    } catch (err) {
      showToast(`Erreur création workflow : ${String(err)}`, 'error');
    }
  }

  private async handleDeleteWorkflow(wf: WorkflowDefinition): Promise<void> {
    const ok = await confirmAction({
      title: `Supprimer le workflow « ${wf.name} » ?`,
      message: 'Le fichier de workflow sera retiré de .voice2notes/workflows/.',
      confirmLabel: 'Supprimer',
      danger: true,
    });
    if (!ok) return;
    try {
      await workflowDelete(wf.id);
      await this.loadWorkflows();
      showToast('Workflow supprimé');
    } catch (err) {
      showToast(`Erreur suppression : ${String(err)}`, 'error');
    }
  }

  private async handleRunWorkflow(id: string): Promise<void> {
    this.runningWorkflowId = id;
    try {
      const report = await workflowRun(id, '');
      this.lastRunReport = report;
      if (this.autoSpeak && report.spoken_responses.length > 0) {
        void speakText(
          report.spoken_responses.join('. '),
          this.shared.config?.voice.language ?? 'fr',
        );
      }
      showToast(
        report.succeeded ? 'Workflow exécuté' : 'Workflow en échec',
        report.succeeded ? 'success' : 'error',
      );
    } catch (err) {
      showToast(`Erreur workflow : ${String(err)}`, 'error');
    } finally {
      this.runningWorkflowId = null;
    }
  }

  render() {
    const aiOffline = isAiOffline();
    return (
      <div class="v2n-stack">
        {aiOffline && (
          <ds-block section class="v2n-card" label="Information FreeLLMAPI">
            <div class="v2n-stack">
              <ds-alert dismissible type="info" heading="Mode hors-ligne (FreeLLMAPI non connecté)">
                L'Assistant bascule automatiquement sur la recherche plein texte locale dans tes
                notes. Configure FreeLLMAPI ou une source externe (Groq, OpenRouter, Gemini…) pour
                activer les synthèses IA.
              </ds-alert>
              <div class="v2n-actions-row">
                <ds-trigger
                  target="#v2n-app"
                  action='navigate:["settings"]'
                  type="button"
                  mods="sm,stl-2"
                >
                  <ds-icon type="cog"></ds-icon>
                  <span>Configurer les sources LLM</span>
                </ds-trigger>
              </div>
            </div>
          </ds-block>
        )}

        <ds-block section class="v2n-card" label="Assistant sur le dépôt Git">
          <div class="v2n-stack">
            <div class="v2n-list-header">
              <ds-title block>
                <h2>Assistant sur le dépôt Git</h2>
              </ds-title>
              <div class="v2n-toggle-label">
                <span>Lecture vocale (TTS)</span>
                <ds-toggle
                  type="switch"
                  name="auto_speak"
                  checked={this.autoSpeak}
                  onToggle={(ev) => {
                    this.autoSpeak = Boolean((ev.target as HTMLDsToggleElement).checked);
                  }}
                >
                  Lecture vocale (TTS)
                </ds-toggle>
              </div>
            </div>

            <form class="v2n-inline-form" onSubmit={(ev) => void this.handleAsk(ev)}>
              <ds-field label="Interroger mes notes ou déclencher un workflow">
                <input
                  type="text"
                  value={this.question}
                  placeholder="Ex : Résume mes tâches en cours / Qu'ai-je noté dans Projets ?"
                  autocomplete="off"
                  onInput={(ev) => (this.question = (ev.target as HTMLInputElement).value)}
                />
              </ds-field>
              <ds-trigger
                target="#v2n-assistant"
                action="submitQuestion"
                type="button"
                mods="sm,stl-1"
                disabled={this.asking}
              >
                <ds-icon type="chat"></ds-icon>
                <span>{this.asking ? 'Réflexion…' : 'Demander'}</span>
              </ds-trigger>
            </form>

            {this.asking && (
              <ds-loader label="Interrogation du dépôt Git…" show-label></ds-loader>
            )}

            {this.replies.length > 0 ? (
              <div class="v2n-stack">
                {this.replies
                  .map((item, origIdx) => ({ item, origIdx }))
                  .reverse()
                  .map(({ item, origIdx }) => (
                    <article class="v2n-subform" key={origIdx}>
                      <div class="v2n-muted">
                        <strong>Vous :</strong> {item.question}
                      </div>
                      <div style={{ whiteSpace: 'pre-wrap' }}>{item.reply.answer_text}</div>
                      <div class="v2n-meta-row">
                        {item.reply.triggered_workflow_id && (
                          <ds-badge type="info">
                            Workflow : {item.reply.triggered_workflow_id}
                          </ds-badge>
                        )}
                        {item.reply.routed_via && (
                          <ds-badge
                            type={
                              item.reply.source_endpoint === 'backup_server'
                                ? 'warning'
                                : item.reply.source_endpoint === 'primary_local'
                                  ? 'success'
                                  : 'neutral'
                            }
                          >
                            {item.reply.routed_via}
                          </ds-badge>
                        )}
                        <ds-trigger
                          target="#v2n-assistant"
                          action={`speakReply:${JSON.stringify([origIdx])}`}
                          type="control"
                          class="v2n-chip"
                        >
                          Lire (TTS)
                        </ds-trigger>
                      </div>
                      {item.reply.referenced_paths.length > 0 && (
                        <div class="v2n-chip-row">
                          {item.reply.referenced_paths.map((p) => (
                            <ds-trigger
                              key={p}
                              target="#v2n-app"
                              action={`openNote:${JSON.stringify([p])}`}
                              type="control"
                              class="v2n-chip"
                            >
                              {p}
                            </ds-trigger>
                          ))}
                        </div>
                      )}
                    </article>
                  ))}
              </div>
            ) : (
              <p class="v2n-muted">
                Pose une question en langage naturel sur tes notes Markdown ou prononce un
                déclencheur de workflow.
              </p>
            )}
          </div>
        </ds-block>

        <ds-block section class="v2n-card" label="Moteur d'Automations Embarqué">
          <div class="v2n-stack">
            <div class="v2n-list-header">
              <ds-title block>
                <h2>Moteur d'Automations Embarqué (Workflows DAG)</h2>
              </ds-title>
              <ds-trigger
                target="#v2n-assistant"
                action="toggleCreateWorkflow"
                type="button"
                mods="sm,stl-1"
              >
                <ds-icon type={this.creatingWorkflow ? 'cancel' : 'plus'}></ds-icon>
                <span>{this.creatingWorkflow ? 'Fermer' : 'Nouveau workflow'}</span>
              </ds-trigger>
            </div>

            {this.creatingWorkflow && (
              <form class="v2n-subform" onSubmit={(ev) => void this.handleCreateWorkflow(ev)}>
                <div class="v2n-grid-2">
                  <ds-field label="Nom du workflow">
                    <input
                      type="text"
                      value={this.wfName}
                      placeholder="Ex : Synthèse projet Alpha"
                      required
                      onInput={(ev) => (this.wfName = (ev.target as HTMLInputElement).value)}
                    />
                  </ds-field>
                  <ds-field label="Phrase vocale déclencheur (optionnel)">
                    <input
                      type="text"
                      value={this.wfTrigger}
                      placeholder="Ex : briefing alpha"
                      onInput={(ev) => (this.wfTrigger = (ev.target as HTMLInputElement).value)}
                    />
                  </ds-field>
                </div>
                <ds-field label="Consigne LLM (utilise {{tasks.output}} ou {{trigger.input}})">
                  <textarea
                    rows={3}
                    value={this.wfPrompt}
                    required
                    onInput={(ev) => (this.wfPrompt = (ev.target as HTMLTextAreaElement).value)}
                  ></textarea>
                </ds-field>
                <ds-field label="URL Webhook HTTP optionnel (Home Assistant / serveur externe)">
                  <input
                    type="url"
                    value={this.wfWebhook}
                    placeholder="https://mon-serveur/webhook"
                    onInput={(ev) => (this.wfWebhook = (ev.target as HTMLInputElement).value)}
                  />
                </ds-field>
                <div class="v2n-actions-row">
                  <ds-trigger
                    target="#v2n-assistant"
                    action="saveNewWorkflow"
                    type="button"
                    mods="sm,stl-1"
                  >
                    <ds-icon type="ok"></ds-icon>
                    <span>Enregistrer dans le dépôt Git</span>
                  </ds-trigger>
                </div>
              </form>
            )}

            {this.savedWorkflows.length > 0 ? (
              <div class="v2n-stack">
                {this.savedWorkflows.map((wf) => (
                  <div class="v2n-entry-row" key={wf.id}>
                    <div>
                      <strong>{wf.name}</strong>
                      <div class="v2n-muted">
                        {wf.trigger.type === 'voice_command'
                          ? `Voix : « ${wf.trigger.phrase_pattern} »`
                          : wf.trigger.type === 'note_created'
                            ? 'À la création de note'
                            : 'Déclenchement manuel'}{' '}
                        · {wf.steps.length} étape(s)
                      </div>
                    </div>
                    <div class="v2n-actions-row">
                      <ds-badge type={wf.enabled ? 'success' : 'neutral'}>
                        {wf.enabled ? 'Actif' : 'Inactif'}
                      </ds-badge>
                      <ds-trigger
                        target="#v2n-assistant"
                        action={`runWorkflow:${JSON.stringify([wf.id])}`}
                        type="button"
                        mods="xs,stl-2"
                        disabled={this.runningWorkflowId === wf.id}
                      >
                        <ds-icon type="play"></ds-icon>
                        <span>Exécuter</span>
                      </ds-trigger>
                      <ds-trigger
                        target="#v2n-assistant"
                        action={`toggleWorkflowEnabled:${JSON.stringify([wf.id])}`}
                        type="button"
                        mods="xs,stl-3"
                      >
                        <span>{wf.enabled ? 'Pause' : 'Activer'}</span>
                      </ds-trigger>
                      <ds-trigger
                        target="#v2n-assistant"
                        action={`deleteWorkflow:${JSON.stringify([wf.id])}`}
                        type="button"
                        mods="xs,stl-1,danger"
                        label={`Supprimer ${wf.name}`}
                      >
                        <ds-icon type="trash"></ds-icon>
                      </ds-trigger>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p class="v2n-muted">
                Aucun workflow enregistré dans <code>.voice2notes/workflows/</code>. Installe un
                modèle ci-dessous ou crée le tien.
              </p>
            )}

            {this.lastRunReport && (
              <ds-alert
                dismissible
                type={this.lastRunReport.succeeded ? 'success' : 'error'}
                heading={`Exécution : ${this.lastRunReport.workflow_name}`}
                onAlertDismissed={() => {
                  this.lastRunReport = null;
                }}
              >
                {this.lastRunReport.succeeded
                  ? this.lastRunReport.steps.map((s) => `[${s.step_id}] ${s.output}`).join(' | ')
                  : (this.lastRunReport.error ?? 'Erreur inconnue')}
              </ds-alert>
            )}

            <ds-panel type="collapsible">
              <span slot="title">Modèles prêts à l'emploi ({this.templates.length})</span>
              <div class="v2n-stack">
                {this.templates.map((tpl) => (
                  <div class="v2n-entry-row" key={tpl.id}>
                    <div>
                      <strong>{tpl.name}</strong>
                      <div class="v2n-muted">
                        {tpl.steps.length} étapes · versionné en JSON dans Git
                      </div>
                    </div>
                    <ds-trigger
                      target="#v2n-assistant"
                      action={`installTemplate:${JSON.stringify([tpl.id])}`}
                      type="button"
                      mods="xs,stl-2"
                    >
                      <ds-icon type="plus"></ds-icon>
                      <span>Installer</span>
                    </ds-trigger>
                  </div>
                ))}
              </div>
            </ds-panel>
          </div>
        </ds-block>

        <ds-block section class="v2n-card" label="Recherche Sémantique">
          <div class="v2n-stack">
            <div class="v2n-list-header">
              <ds-title block>
                <h2>Recherche Sémantique (/v1/embeddings)</h2>
              </ds-title>
              <ds-trigger
                target="#v2n-assistant"
                action="reindexSemantic"
                type="button"
                mods="sm,stl-2"
                disabled={this.reindexing}
              >
                <ds-icon type="arrows-cw"></ds-icon>
                <span>{this.reindexing ? 'Indexation…' : 'Indexer le dépôt'}</span>
              </ds-trigger>
            </div>
            {this.semanticReport && (
              <p class="v2n-muted">
                {this.semanticReport.total_indexed} note(s) indexée(s) (
                {this.semanticReport.updated_count} mise(s) à jour).
              </p>
            )}
            <form
              class="v2n-inline-form"
              onSubmit={(ev) => {
                ev.preventDefault();
                void this.runSemanticSearch();
              }}
            >
              <ds-field label="Rechercher par sens">
                <input
                  type="search"
                  value={this.semanticQuery}
                  placeholder="Idée proche, concept, sujet…"
                  onInput={(ev) => (this.semanticQuery = (ev.target as HTMLInputElement).value)}
                />
              </ds-field>
              <ds-trigger
                target="#v2n-assistant"
                action="runSemanticSearch"
                type="button"
                mods="sm,stl-2"
              >
                <ds-icon type="search"></ds-icon>
                <span>Explorer</span>
              </ds-trigger>
            </form>
            {this.semanticHits.length > 0 && (
              <div class="v2n-stack">
                {this.semanticHits.map((hit) => (
                  <div class="v2n-entry-row" key={hit.relative_path}>
                    <ds-trigger
                      target="#v2n-app"
                      action={`openNote:${JSON.stringify([hit.relative_path])}`}
                      type="control"
                      class="v2n-entry-main"
                    >
                      <ds-icon type="doc"></ds-icon>
                      <div>
                        <strong>{hit.title}</strong>
                        <div class="v2n-muted">
                          {hit.relative_path} · {hit.snippet}
                        </div>
                      </div>
                    </ds-trigger>
                    <ds-badge type="info">{Math.round(hit.similarity * 100)} %</ds-badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        </ds-block>
      </div>
    );
  }
}
