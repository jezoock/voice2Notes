import type { AppStatus, DictationSession } from '../types';
import { escapeHtml } from '../utils/html';

export interface DictaphoneViewState {
  session: DictationSession | null;
  analyzing: boolean;
  wakeWord: string;
  status: AppStatus | null;
  speechApiSupported: boolean;
  lastError: string | null;
}

export interface DictaphoneHandlers {
  onToggleRecord: () => void;
  onFeedUtterance: (text: string) => void;
  onFinishAndOrganize: () => void;
  onProcessInbox: () => void;
}

export function renderDictaphoneView(view: DictaphoneViewState): string {
  const isRecording = view.session?.status === 'recording';
  const isPaused = view.session?.status === 'paused';
  const hasSegments = (view.session?.segments.length ?? 0) > 0;
  const inboxCount = view.status?.inbox_count ?? 0;

  const quickCommands = [
    `${view.wakeWord} organise dans Theme-A`,
    `${view.wakeWord} nouvelle section Idées`,
    `${view.wakeWord} annule`,
    `${view.wakeWord} termine`,
  ];

  return `
    <section class="v2n-card v2n-dictaphone-hero">
      <button
        id="v2n-record-toggle"
        type="button"
        class="v2n-record-btn ${isRecording ? 'v2n-record-btn--recording' : ''}"
        aria-pressed="${isRecording}"
        aria-label="${isRecording ? 'Arrêter la dictée' : 'Démarrer le dictaphone'}"
        ${view.analyzing ? 'disabled' : ''}
      >
        <ds-icon type="${isRecording ? 'stop' : 'play'}"></ds-icon>
      </button>

      <div>
        <strong>${
          view.analyzing
            ? 'Analyse & classement via FreeLLMAPI…'
            : isRecording
              ? 'Écoute active…'
              : isPaused
                ? 'Dictée en pause'
                : 'Prêt à dicter'
        }</strong>
        <p class="v2n-muted">
          ${
            view.speechApiSupported
              ? 'Parle librement ou prononce une commande vocale de contrôle.'
              : 'Micro Web Speech indisponible dans ce navigateur : utilise la saisie ou le plugin Android natif.'
          }
        </p>
      </div>

      ${view.analyzing ? '<ds-loader label="Analyse de la note en cours" show-label></ds-loader>' : ''}

      <div class="v2n-meta-row">
        <ds-badge type="${view.session?.current_theme ? 'info' : 'neutral'}">
          ${
            view.session?.current_theme
              ? `Thème : ${escapeHtml(view.session.current_theme)}`
              : 'Thème : auto'
          }
        </ds-badge>
        ${
          view.session?.current_section_hint
            ? `<ds-badge type="info">Section : ${escapeHtml(view.session.current_section_hint)}</ds-badge>`
            : ''
        }
        ${
          view.session?.requested_new_doc
            ? `<ds-badge type="info">Nouveau doc : ${escapeHtml(view.session.requested_new_doc)}</ds-badge>`
            : ''
        }
        <ds-badge type="neutral">Stockage : Git Markdown</ds-badge>
      </div>

      ${
        view.lastError
          ? `<ds-alert type="error" heading="Erreur d'analyse">${escapeHtml(view.lastError)}</ds-alert>`
          : ''
      }
    </section>

    <section class="v2n-card v2n-stack">
      <form id="v2n-utterance-form" class="v2n-inline-form">
        <ds-field label="Segment vocal / saisie rapide">
          <input
            id="v2n-utterance-input"
            type="text"
            placeholder="${escapeHtml(view.wakeWord)} organise dans Theme-A"
            autocomplete="off"
          />
        </ds-field>
        <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary" ${view.analyzing ? 'disabled' : ''}>
          <ds-icon type="plus"></ds-icon>
          <span>Ajouter</span>
        </button>
      </form>

      <div class="v2n-chip-row" aria-label="Commandes vocales rapides">
        ${quickCommands
          .map(
            (cmd) => `
              <button type="button" class="v2n-chip" data-quick-cmd="${escapeHtml(cmd)}">
                ${escapeHtml(cmd)}
              </button>
            `,
          )
          .join('')}
      </div>

      ${
        hasSegments
          ? `
            <div class="v2n-transcript-list">
              ${view
                .session!.segments.map(
                  (seg) => `
                    <article class="v2n-transcript-item">
                      <div class="v2n-transcript-item__meta">
                        ${seg.theme ? `<ds-badge type="info">${escapeHtml(seg.theme)}</ds-badge>` : ''}
                        ${seg.section_hint ? `<ds-badge type="neutral">## ${escapeHtml(seg.section_hint)}</ds-badge>` : ''}
                      </div>
                      <p>${escapeHtml(seg.text)}</p>
                    </article>
                  `,
                )
                .join('')}
            </div>
            <div class="v2n-actions-row">
              <button
                id="v2n-finish-organize"
                type="button"
                class="v2n-icon-btn v2n-icon-btn--primary"
                ${view.analyzing ? 'disabled' : ''}
              >
                <ds-icon type="ok"></ds-icon>
                <span>Terminer & proposer le classement</span>
              </button>
            </div>
          `
          : '<p class="v2n-muted">Aucun segment dicté dans cette session.</p>'
      }
    </section>

    ${
      inboxCount > 0
        ? `
          <section class="v2n-card v2n-stack">
            <ds-alert type="warning" heading="${inboxCount} note(s) hors-ligne en attente dans _inbox/">
              Ces dictées ont été sauvegardées localement en attendant une instance FreeLLMAPI disponible.
            </ds-alert>
            <div>
              <button id="v2n-process-inbox" type="button" class="v2n-icon-btn v2n-icon-btn--primary" ${view.analyzing ? 'disabled' : ''}>
                <ds-icon type="arrows-cw"></ds-icon>
                <span>Analyser les brouillons _inbox</span>
              </button>
            </div>
          </section>
        `
        : ''
    }
  `;
}

export function bindDictaphoneEvents(container: HTMLElement, handlers: DictaphoneHandlers): void {
  container.querySelector<HTMLButtonElement>('#v2n-record-toggle')?.addEventListener('click', () => {
    handlers.onToggleRecord();
  });

  const form = container.querySelector<HTMLFormElement>('#v2n-utterance-form');
  const input = container.querySelector<HTMLInputElement>('#v2n-utterance-input');
  form?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const text = input?.value.trim() ?? '';
    if (!text) return;
    if (input) input.value = '';
    handlers.onFeedUtterance(text);
  });

  container.querySelectorAll<HTMLButtonElement>('[data-quick-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cmd = btn.dataset.quickCmd;
      if (cmd) handlers.onFeedUtterance(cmd);
    });
  });

  container
    .querySelector<HTMLButtonElement>('#v2n-finish-organize')
    ?.addEventListener('click', () => {
      handlers.onFinishAndOrganize();
    });

  container
    .querySelector<HTMLButtonElement>('#v2n-process-inbox')
    ?.addEventListener('click', () => {
      handlers.onProcessInbox();
    });
}
