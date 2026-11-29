import type { ClassificationProposal, PendingProposalBundle, VaultOperation } from '../types';
import { escapeHtml } from '../utils/html';

export interface ProposalsViewState {
  bundles: PendingProposalBundle[];
  busyId: string | null;
  editingId: string | null;
}

export interface ProposalsHandlers {
  onApprove: (proposal: ClassificationProposal) => void;
  onReject: (proposalId: string, keepInInbox: boolean) => void;
  onToggleEdit: (proposalId: string | null) => void;
  onSaveEdits: (proposal: ClassificationProposal) => void;
  onRefresh: () => void;
}

function sourceBadge(proposal: ClassificationProposal): string {
  if (proposal.source_endpoint === 'backup_server') {
    return `<ds-badge type="warning">Backup${proposal.routed_via ? ` · ${escapeHtml(proposal.routed_via)}` : ''}</ds-badge>`;
  }
  if (proposal.source_endpoint === 'primary_local') {
    return `<ds-badge type="success">Local${proposal.routed_via ? ` · ${escapeHtml(proposal.routed_via)}` : ''}</ds-badge>`;
  }
  return '';
}

function renderOperationEditor(op: VaultOperation, index: number): string {
  const contentField =
    op.op === 'create_doc'
      ? `
        <ds-field label="Titre">
          <input type="text" data-op-idx="${index}" data-op-field="title" value="${escapeHtml(op.title)}" />
        </ds-field>
        <ds-field label="Contenu Markdown">
          <textarea rows="5" data-op-idx="${index}" data-op-field="content_markdown">${escapeHtml(op.content_markdown)}</textarea>
        </ds-field>
      `
      : op.op === 'append_to_doc' || op.op === 'insert_under_heading'
        ? `
          ${
            op.op === 'insert_under_heading'
              ? `
                <ds-field label="Section cible">
                  <input type="text" data-op-idx="${index}" data-op-field="heading" value="${escapeHtml(op.heading)}" />
                </ds-field>
              `
              : ''
          }
          <ds-field label="Texte Markdown à insérer">
            <textarea rows="4" data-op-idx="${index}" data-op-field="markdown_chunk">${escapeHtml(op.markdown_chunk)}</textarea>
          </ds-field>
        `
        : '';

  return `
    <div class="v2n-op-edit-box">
      <ds-field label="Chemin cible dans le vault">
        <input type="text" data-op-idx="${index}" data-op-field="relative_path" value="${escapeHtml(op.relative_path)}" />
      </ds-field>
      ${contentField}
    </div>
  `;
}

export function renderProposalsView(state: ProposalsViewState): string {
  if (state.bundles.length === 0) {
    return `
      <section class="v2n-card v2n-stack">
        <div class="v2n-list-header">
          <h2 class="v2n-h2">Propositions IA en attente</h2>
          <button id="v2n-refresh-proposals" type="button" class="v2n-icon-btn">
            <ds-icon type="arrows-cw"></ds-icon>
            <span>Actualiser</span>
          </button>
        </div>
        <ds-alert type="info" heading="Aucune proposition en attente">
          Enregistre une note vocale et choisis « 3. Classement auto (Agent IA) », ou retraite les brouillons de <code>_inbox/</code> pour voir ici les propositions de classement avant écriture Git.
        </ds-alert>
      </section>
    `;
  }

  return state.bundles
    .map(({ proposal, preview }) => {
      const isBusy = state.busyId === proposal.proposal_id;
      const isEditing = state.editingId === proposal.proposal_id;

      return `
        <article class="v2n-card v2n-stack" data-proposal-card="${escapeHtml(proposal.proposal_id)}">
          <div class="v2n-proposal-header">
            <div>
              <h2 class="v2n-h2">${escapeHtml(proposal.summary)}</h2>
              <div class="v2n-meta-row v2n-meta-row--left">
                ${
                  proposal.target_theme
                    ? `<ds-badge type="info">Thème : ${escapeHtml(proposal.target_theme)}</ds-badge>`
                    : ''
                }
                ${sourceBadge(proposal)}
                ${
                  proposal.inbox_source_path
                    ? `<ds-badge type="neutral">Issu de ${escapeHtml(proposal.inbox_source_path)}</ds-badge>`
                    : ''
                }
              </div>
            </div>
          </div>

          ${
            isEditing
              ? `
                <form class="v2n-stack" data-edit-form="${escapeHtml(proposal.proposal_id)}">
                  <ds-field label="Résumé retenu">
                    <input type="text" name="summary" value="${escapeHtml(proposal.summary)}" />
                  </ds-field>
                  ${proposal.operations.map((op, idx) => renderOperationEditor(op, idx)).join('')}
                  <div class="v2n-actions-row">
                    <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary">
                      <ds-icon type="ok"></ds-icon>
                      <span>Mettre à jour l'aperçu</span>
                    </button>
                    <button type="button" class="v2n-icon-btn" data-cancel-edit>
                      <span>Annuler</span>
                    </button>
                  </div>
                </form>
              `
              : `
                <div class="v2n-stack">
                  ${preview.operations
                    .map(
                      (op) => `
                        <ds-panel type="collapsible" expanded>
                          <span slot="title">${escapeHtml(op.action_label)} — <code>${escapeHtml(op.relative_path)}</code></span>
                          <div class="v2n-diff-box" role="region" aria-label="Aperçu des modifications">
                            ${op.diff_lines
                              .map(
                                (line) => `
                                  <div class="v2n-diff-line v2n-diff-line--${line.kind}">
                                    <span class="v2n-diff-sign">${
                                      line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '
                                    }</span>
                                    <span>${escapeHtml(line.text)}</span>
                                  </div>
                                `,
                              )
                              .join('')}
                          </div>
                        </ds-panel>
                      `,
                    )
                    .join('')}
                </div>
              `
          }

          <div class="v2n-actions-row">
            <button
              type="button"
              class="v2n-icon-btn v2n-icon-btn--primary"
              data-approve="${escapeHtml(proposal.proposal_id)}"
              ${isBusy || isEditing ? 'disabled' : ''}
            >
              <ds-icon type="ok-circle"></ds-icon>
              <span>Valider & committer</span>
            </button>
            <button
              type="button"
              class="v2n-icon-btn"
              data-toggle-edit="${escapeHtml(proposal.proposal_id)}"
              ${isBusy ? 'disabled' : ''}
            >
              <ds-icon type="pencil"></ds-icon>
              <span>${isEditing ? 'Fermer édition' : 'Ajuster'}</span>
            </button>
            <button
              type="button"
              class="v2n-icon-btn"
              data-keep-inbox="${escapeHtml(proposal.proposal_id)}"
              ${isBusy ? 'disabled' : ''}
            >
              <span>Garder en _inbox</span>
            </button>
            <button
              type="button"
              class="v2n-icon-btn v2n-icon-btn--danger"
              data-reject="${escapeHtml(proposal.proposal_id)}"
              ${isBusy ? 'disabled' : ''}
            >
              <ds-icon type="trash"></ds-icon>
              <span>Rejeter</span>
            </button>
          </div>
        </article>
      `;
    })
    .join('');
}

export function bindProposalsEvents(
  container: HTMLElement,
  state: ProposalsViewState,
  handlers: ProposalsHandlers,
): void {
  container
    .querySelector<HTMLButtonElement>('#v2n-refresh-proposals')
    ?.addEventListener('click', () => handlers.onRefresh());

  const findProposal = (id: string | undefined): ClassificationProposal | undefined =>
    state.bundles.find((b) => b.proposal.proposal_id === id)?.proposal;

  container.querySelectorAll<HTMLButtonElement>('[data-approve]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const proposal = findProposal(btn.dataset.approve);
      if (proposal) handlers.onApprove(proposal);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-toggle-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.toggleEdit ?? null;
      handlers.onToggleEdit(state.editingId === id ? null : id);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-cancel-edit]').forEach((btn) => {
    btn.addEventListener('click', () => handlers.onToggleEdit(null));
  });

  container.querySelectorAll<HTMLButtonElement>('[data-keep-inbox]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.keepInbox;
      if (id) handlers.onReject(id, true);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-reject]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.reject;
      if (id) handlers.onReject(id, false);
    });
  });

  container.querySelectorAll<HTMLFormElement>('[data-edit-form]').forEach((form) => {
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const id = form.dataset.editForm;
      const original = findProposal(id);
      if (!original) return;

      const edited: ClassificationProposal = structuredClone(original);
      const summaryInput = form.querySelector<HTMLInputElement>('input[name="summary"]');
      if (summaryInput && summaryInput.value.trim()) {
        edited.summary = summaryInput.value.trim();
      }

      form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-op-idx]').forEach((el) => {
        const idx = Number(el.dataset.opIdx);
        const field = el.dataset.opField;
        const op = edited.operations[idx];
        if (!op || !field) return;

        if (field === 'relative_path') {
          op.relative_path = el.value.trim();
        } else if (field === 'title' && op.op === 'create_doc') {
          op.title = el.value.trim();
        } else if (field === 'content_markdown' && op.op === 'create_doc') {
          op.content_markdown = el.value;
        } else if (field === 'heading' && op.op === 'insert_under_heading') {
          op.heading = el.value.trim();
        } else if (
          field === 'markdown_chunk' &&
          (op.op === 'append_to_doc' || op.op === 'insert_under_heading')
        ) {
          op.markdown_chunk = el.value;
        }
      });

      handlers.onSaveEdits(edited);
    });
  });
}
