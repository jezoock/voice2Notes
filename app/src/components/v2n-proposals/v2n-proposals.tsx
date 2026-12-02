import { Component, Method, State, h } from '@stencil/core';
import {
  approveProposal,
  previewEditedProposal,
  rejectProposal,
} from '../../services/tauri-bridge';
import {
  getStoreState,
  notifyVaultMutated,
  refreshProposals,
  setProposalsState,
  showToast,
  subscribeStore,
} from '../../state/app-store';
import type { ClassificationProposal, PendingProposalBundle } from '../../types';

@Component({
  tag: 'v2n-proposals',
  shadow: false,
})
export class V2nProposals {
  @State() bundles: PendingProposalBundle[] = getStoreState().proposals;
  @State() busyId: string | null = null;
  @State() editingDraft: ClassificationProposal | null = null;

  private unsubscribe?: () => void;

  connectedCallback(): void {
    this.unsubscribe = subscribeStore((s) => {
      this.bundles = s.proposals;
    });
  }

  disconnectedCallback(): void {
    this.unsubscribe?.();
  }

  // ==========================================================================
  // Actions invocables via <ds-trigger target="#v2n-proposals" action="...">
  // ==========================================================================

  @Method()
  async approveById(proposalId: string): Promise<void> {
    const bundle = this.bundles.find((b) => b.proposal.proposal_id === proposalId);
    if (!bundle) return;
    await this.handleApprove(bundle.proposal);
  }

  @Method()
  async toggleEditById(proposalId: string): Promise<void> {
    if (this.editingDraft?.proposal_id === proposalId) {
      this.editingDraft = null;
      return;
    }
    const bundle = this.bundles.find((b) => b.proposal.proposal_id === proposalId);
    if (bundle) {
      this.editingDraft = structuredClone(bundle.proposal);
    }
  }

  @Method()
  async cancelEdit(): Promise<void> {
    this.editingDraft = null;
  }

  @Method()
  async saveEdits(): Promise<void> {
    await this.handleSaveEdits();
  }

  @Method()
  async rejectById(proposalId: string, keepInInbox: boolean): Promise<void> {
    await this.handleReject(proposalId, keepInInbox);
  }

  private async handleApprove(proposal: ClassificationProposal): Promise<void> {
    this.busyId = proposal.proposal_id;
    try {
      const report = await approveProposal(proposal);
      await refreshProposals();
      notifyVaultMutated();
      showToast(`Classé et committé (${report.applied_paths.length} opération(s))`, 'success');
    } catch (err) {
      showToast(`Échec validation : ${String(err)}`, 'error');
    } finally {
      this.busyId = null;
    }
  }

  private async handleReject(id: string, keepInInbox: boolean): Promise<void> {
    this.busyId = id;
    try {
      const inboxPath = await rejectProposal(id, keepInInbox);
      await refreshProposals();
      showToast(inboxPath ? `Conservé dans ${inboxPath}` : 'Proposition rejetée');
    } catch (err) {
      showToast(`Erreur : ${String(err)}`, 'error');
    } finally {
      this.busyId = null;
    }
  }

  private async handleSaveEdits(ev?: Event): Promise<void> {
    ev?.preventDefault();
    if (!this.editingDraft) return;
    const edited = structuredClone(this.editingDraft);
    try {
      const preview = await previewEditedProposal(edited);
      const next = this.bundles.map((b) =>
        b.proposal.proposal_id === edited.proposal_id ? { proposal: edited, preview } : b,
      );
      setProposalsState(next);
      this.editingDraft = null;
      showToast('Aperçu mis à jour', 'success');
    } catch (err) {
      showToast(`Proposition invalide : ${String(err)}`, 'error');
    }
  }

  render() {
    if (this.bundles.length === 0) {
      return (
        <ds-block section class="v2n-card" label="Propositions IA en attente">
          <div class="v2n-stack">
            <div class="v2n-list-header">
              <ds-title block>
                <h2>Propositions IA en attente</h2>
              </ds-title>
              <ds-trigger
                target="#v2n-app"
                action="refreshProposals"
                type="button"
                mods="sm,stl-2"
              >
                <ds-icon type="arrows-cw"></ds-icon>
                <span>Actualiser</span>
              </ds-trigger>
            </div>
            <ds-alert dismissible type="info" heading="Aucune proposition en attente">
              Enregistre une note vocale et choisis « 3. Classement auto (Agent IA) », ou retraite
              les brouillons de <code>_inbox/</code> pour voir ici les propositions de classement
              avant écriture Git.
            </ds-alert>
          </div>
        </ds-block>
      );
    }

    return (
      <div class="v2n-stack">
        {this.bundles.map(({ proposal, preview }) => {
          const isBusy = this.busyId === proposal.proposal_id;
          const isEditing = this.editingDraft?.proposal_id === proposal.proposal_id;
          const draft = isEditing ? this.editingDraft! : null;

          return (
            <ds-block article class="v2n-card" key={proposal.proposal_id}>
              <div class="v2n-stack">
                <div>
                  <ds-title block>
                    <h2>{proposal.summary}</h2>
                  </ds-title>
                  <div class="v2n-meta-row">
                    {proposal.target_theme && (
                      <ds-badge type="info">Thème : {proposal.target_theme}</ds-badge>
                    )}
                    {proposal.source_endpoint && (
                      <ds-badge
                        type={
                          proposal.source_endpoint === 'backup_server' ? 'warning' : 'success'
                        }
                      >
                        {proposal.source_endpoint === 'backup_server' ? 'Externe' : 'Local'}
                        {proposal.routed_via ? ` · ${proposal.routed_via}` : ''}
                      </ds-badge>
                    )}
                    {proposal.inbox_source_path && (
                      <ds-badge type="neutral">Issu de {proposal.inbox_source_path}</ds-badge>
                    )}
                  </div>
                </div>

                {draft ? (
                  <form class="v2n-stack" onSubmit={(ev) => void this.handleSaveEdits(ev)}>
                    <ds-field label="Résumé retenu">
                      <input
                        type="text"
                        value={draft.summary}
                        onInput={(ev) => {
                          draft.summary = (ev.target as HTMLInputElement).value;
                          this.editingDraft = { ...draft };
                        }}
                      />
                    </ds-field>
                    {draft.operations.map((op, idx) => (
                      <div class="v2n-subform" key={idx}>
                        <ds-field label="Chemin cible dans le vault">
                          <input
                            type="text"
                            value={op.relative_path}
                            onInput={(ev) => {
                              op.relative_path = (ev.target as HTMLInputElement).value;
                              this.editingDraft = { ...draft };
                            }}
                          />
                        </ds-field>
                        {op.op === 'create_doc' && (
                          <div class="v2n-stack">
                            <ds-field label="Titre">
                              <input
                                type="text"
                                value={op.title}
                                onInput={(ev) => {
                                  op.title = (ev.target as HTMLInputElement).value;
                                  this.editingDraft = { ...draft };
                                }}
                              />
                            </ds-field>
                            <ds-field label="Contenu Markdown">
                              <textarea
                                rows={5}
                                value={op.content_markdown}
                                onInput={(ev) => {
                                  op.content_markdown = (ev.target as HTMLTextAreaElement).value;
                                  this.editingDraft = { ...draft };
                                }}
                              ></textarea>
                            </ds-field>
                          </div>
                        )}
                        {(op.op === 'append_to_doc' || op.op === 'insert_under_heading') && (
                          <div class="v2n-stack">
                            {op.op === 'insert_under_heading' && (
                              <ds-field label="Section cible">
                                <input
                                  type="text"
                                  value={op.heading}
                                  onInput={(ev) => {
                                    op.heading = (ev.target as HTMLInputElement).value;
                                    this.editingDraft = { ...draft };
                                  }}
                                />
                              </ds-field>
                            )}
                            <ds-field label="Texte Markdown à insérer">
                              <textarea
                                rows={4}
                                value={op.markdown_chunk}
                                onInput={(ev) => {
                                  op.markdown_chunk = (ev.target as HTMLTextAreaElement).value;
                                  this.editingDraft = { ...draft };
                                }}
                              ></textarea>
                            </ds-field>
                          </div>
                        )}
                      </div>
                    ))}
                    <div class="v2n-actions-row">
                      <ds-trigger
                        target="#v2n-proposals"
                        action="saveEdits"
                        type="button"
                        mods="sm,stl-1"
                      >
                        <ds-icon type="ok"></ds-icon>
                        <span>Mettre à jour l'aperçu</span>
                      </ds-trigger>
                      <ds-trigger
                        target="#v2n-proposals"
                        action="cancelEdit"
                        type="button"
                        mods="sm,stl-2"
                      >
                        <span>Annuler</span>
                      </ds-trigger>
                    </div>
                  </form>
                ) : (
                  <div class="v2n-stack">
                    {preview.operations.map((op) => (
                      <ds-panel type="collapsible" expanded>
                        <span slot="title">
                          {op.action_label} — <code>{op.relative_path}</code>
                        </span>
                        <div class="v2n-diff-box" role="region" aria-label="Aperçu des modifications">
                          {op.diff_lines.map((line) => (
                            <div class={`v2n-diff-line v2n-diff-line--${line.kind}`}>
                              <span class="v2n-diff-sign">
                                {line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}
                              </span>
                              <span>{line.text}</span>
                            </div>
                          ))}
                        </div>
                      </ds-panel>
                    ))}
                  </div>
                )}

                <div class="v2n-actions-row">
                  <ds-trigger
                    target="#v2n-proposals"
                    action={`approveById:${JSON.stringify([proposal.proposal_id])}`}
                    type="button"
                    mods="sm,stl-1"
                    disabled={isBusy || isEditing}
                  >
                    <ds-icon type="ok-circle"></ds-icon>
                    <span>Valider &amp; committer</span>
                  </ds-trigger>
                  <ds-trigger
                    target="#v2n-proposals"
                    action={`toggleEditById:${JSON.stringify([proposal.proposal_id])}`}
                    type="button"
                    mods="sm,stl-2"
                    disabled={isBusy}
                  >
                    <ds-icon type="pencil"></ds-icon>
                    <span>{isEditing ? 'Fermer édition' : 'Ajuster'}</span>
                  </ds-trigger>
                  <ds-trigger
                    target="#v2n-proposals"
                    action={`rejectById:${JSON.stringify([proposal.proposal_id, true])}`}
                    type="button"
                    mods="sm,stl-3"
                    disabled={isBusy}
                  >
                    <span>Garder en _inbox</span>
                  </ds-trigger>
                  <ds-trigger
                    target="#v2n-proposals"
                    action={`rejectById:${JSON.stringify([proposal.proposal_id, false])}`}
                    type="button"
                    mods="sm,stl-1,danger"
                    disabled={isBusy}
                  >
                    <ds-icon type="trash"></ds-icon>
                    <span>Rejeter</span>
                  </ds-trigger>
                </div>
              </div>
            </ds-block>
          );
        })}
      </div>
    );
  }
}
