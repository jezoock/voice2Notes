import type { AppStatus, DictationSession, EndpointSource } from '../types';
import { escapeHtml } from '../utils/html';

export interface CapturedRecordingDraft {
  audioFilePath: string | null;
  audioPreviewUrl: string | null;
  sourceVaultRelPath?: string | null;
  mimeType: string | null;
  durationMs: number;
  sizeBytes: number;
  rawTranscript: string;
  cleanedMarkdown: string;
  title: string;
  selectedTheme: string; // nom d'un thème existant ou '__new__'
  newThemeName: string;
  tags: string[];
  mode: 'choose' | 'raw' | 'ai_cleaned';
  keepAudioFile: boolean;
  processingAi: boolean;
  saving: boolean;
  aiModelUsed: string | null;
  aiEndpointUsed: EndpointSource | null;
  error: string | null;
}

export interface DictaphoneViewState {
  session: DictationSession | null;
  isRecording: boolean;
  elapsedSec: number;
  analyzing: boolean;
  wakeWord: string;
  status: AppStatus | null;
  audioCaptureSupported: boolean;
  lastError: string | null;
  captured: CapturedRecordingDraft | null;
  existingThemes: string[];
}

export interface DictaphoneHandlers {
  onToggleRecord: () => void;
  onFeedUtterance: (text: string) => void;
  onFinishToWizard: () => void;
  onProcessInbox: () => void;
  onChooseRawStore: () => void;
  onCleanWithAi: () => void;
  onAutoOrganizeAgent: () => void;
  onDiscardCaptured: () => void;
  onOpenSettings: () => void;
  onUpdateCapturedDraft: (patch: Partial<CapturedRecordingDraft>) => void;
  onStoreCaptured: (payload: {
    theme: string;
    title: string;
    markdownBody: string;
    keepAudioFile: boolean;
  }) => void;
}

export function formatDuration(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} Mo`;
}

function renderPostRecordingWizard(
  captured: CapturedRecordingDraft,
  existingThemes: string[],
  aiOffline: boolean,
): string {
  const durationLabel =
    captured.durationMs > 0 ? formatDuration(Math.round(captured.durationMs / 1000)) : null;
  const sizeLabel = formatBytes(captured.sizeBytes);
  const busy = captured.processingAi || captured.saving;
  const isNewTheme = captured.selectedTheme === '__new__' || existingThemes.length === 0;
  const showStorageForm = captured.mode === 'raw' || captured.mode === 'ai_cleaned';
  const isExistingVaultAudio = Boolean(captured.sourceVaultRelPath);

  return `
    <section class="v2n-card v2n-stack v2n-capture-wizard" aria-label="Traitement de l'enregistrement">
      <div class="v2n-list-header">
        <div>
          <h2 class="v2n-h2">${
            isExistingVaultAudio
              ? 'Traiter cet enregistrement audio'
              : 'Que veux-tu faire de cet enregistrement ?'
          }</h2>
          <div class="v2n-meta-row v2n-meta-row--left">
            ${durationLabel ? `<ds-badge type="info">Durée : ${durationLabel}</ds-badge>` : ''}
            ${sizeLabel ? `<ds-badge type="neutral">${sizeLabel}</ds-badge>` : ''}
            ${
              captured.sourceVaultRelPath
                ? `<ds-badge type="neutral">${escapeHtml(captured.sourceVaultRelPath)}</ds-badge>`
                : ''
            }
            ${
              captured.aiModelUsed
                ? `<ds-badge type="success">Nettoyé via ${escapeHtml(captured.aiModelUsed)} (${captured.aiEndpointUsed === 'backup_server' ? 'Backup' : 'Local'})</ds-badge>`
                : ''
            }
          </div>
        </div>
        <button id="v2n-discard-capture" type="button" class="v2n-icon-btn" ${busy ? 'disabled' : ''}>
          <ds-icon type="trash"></ds-icon>
          <span>${isExistingVaultAudio ? 'Fermer' : 'Supprimer'}</span>
        </button>
      </div>

      ${
        captured.audioPreviewUrl
          ? `<audio class="v2n-audio-player" controls src="${escapeHtml(captured.audioPreviewUrl)}"></audio>`
          : captured.audioFilePath
            ? '<p class="v2n-muted">Fichier audio capturé et prêt pour stockage ou transcription Whisper.</p>'
            : ''
      }

      ${
        captured.error
          ? `
            <ds-alert type="error" heading="Traitement IA indisponible">
              ${escapeHtml(captured.error)}
            </ds-alert>
            <div class="v2n-actions-row">
              <button type="button" class="v2n-icon-btn" data-open-settings>
                <ds-icon type="cog"></ds-icon>
                <span>Configurer FreeLLMAPI</span>
              </button>
            </div>
          `
          : ''
      }

      <div class="v2n-wizard-choices">
        <button
          id="v2n-capture-raw-btn"
          type="button"
          class="v2n-choice-card ${captured.mode === 'raw' ? 'v2n-choice-card--active' : ''}"
          ${busy ? 'disabled' : ''}
        >
          <div class="v2n-choice-card__head">
            <strong>1. Juste stocker l'enregistrement</strong>
            <ds-badge type="success">Hors-ligne</ds-badge>
          </div>
          <span class="v2n-muted">Range l'audio et une note Markdown dans un thème (sans IA).</span>
        </button>

        <button
          id="v2n-capture-ai-btn"
          type="button"
          class="v2n-choice-card ${captured.mode === 'ai_cleaned' ? 'v2n-choice-card--active' : ''}"
          ${busy ? 'disabled' : ''}
        >
          <div class="v2n-choice-card__head">
            <strong>2. Transcrire &amp; nettoyer avec l'IA</strong>
            ${aiOffline ? '<ds-badge type="neutral">FreeLLMAPI requis</ds-badge>' : '<ds-badge type="info">IA prête</ds-badge>'}
          </div>
          <span class="v2n-muted">Whisper + nettoyage Markdown + suggestion automatique du thème.</span>
        </button>

        <button
          id="v2n-capture-agent-btn"
          type="button"
          class="v2n-choice-card"
          ${busy ? 'disabled' : ''}
        >
          <div class="v2n-choice-card__head">
            <strong>3. Classement auto (Agent IA)</strong>
            ${aiOffline ? '<ds-badge type="neutral">FreeLLMAPI requis</ds-badge>' : ''}
          </div>
          <span class="v2n-muted">Propose des ajouts dans tes notes existantes (onglet Propositions).</span>
        </button>
      </div>

      ${
        captured.processingAi
          ? '<ds-loader label="Transcription & nettoyage intelligent via FreeLLMAPI…" show-label></ds-loader>'
          : ''
      }

      ${
        showStorageForm
          ? `
            <form id="v2n-store-capture-form" class="v2n-stack v2n-subform">
              <h3 class="v2n-h3">Choisir ou créer le thème de destination</h3>

              <div class="v2n-grid-2">
                <ds-field label="Thème de destination">
                  <select id="v2n-capture-theme-select" name="theme_select">
                    ${existingThemes
                      .map(
                        (theme) =>
                          `<option value="${escapeHtml(theme)}" ${captured.selectedTheme === theme ? 'selected' : ''}>${escapeHtml(theme)}</option>`,
                      )
                      .join('')}
                    <option value="__new__" ${isNewTheme ? 'selected' : ''}>+ Créer un nouveau thème…</option>
                  </select>
                </ds-field>

                <ds-field label="Titre de la note">
                  <input
                    id="v2n-capture-title"
                    name="capture_title"
                    type="text"
                    value="${escapeHtml(captured.title)}"
                    placeholder="Ex. Compte-rendu réunion"
                    required
                  />
                </ds-field>
              </div>

              ${
                isNewTheme
                  ? `
                    <ds-field label="Nom du nouveau thème (dossier créé automatiquement)">
                      <input
                        id="v2n-capture-new-theme"
                        name="new_theme_name"
                        type="text"
                        value="${escapeHtml(captured.newThemeName)}"
                        placeholder="Ex. Projets, Perso, Idées…"
                        required
                      />
                    </ds-field>
                  `
                  : ''
              }

              <ds-field label="${captured.mode === 'ai_cleaned' ? 'Note nettoyée par l’IA (modifiable avant stockage)' : 'Contenu / notes associées (optionnel)'}">
                <textarea
                  id="v2n-capture-body"
                  name="capture_body"
                  rows="7"
                  placeholder="Tu peux compléter ou ajuster la note avant de la ranger…"
                >${escapeHtml(captured.cleanedMarkdown)}</textarea>
              </ds-field>

              ${
                captured.mode === 'ai_cleaned' && captured.rawTranscript
                  ? `
                    <details class="v2n-details">
                      <summary>Voir la transcription brute d'origine</summary>
                      <p class="v2n-muted">${escapeHtml(captured.rawTranscript)}</p>
                    </details>
                  `
                  : ''
              }

              ${
                captured.audioFilePath && !isExistingVaultAudio
                  ? `
                    <label class="v2n-checkbox-row">
                      <input id="v2n-capture-keep-audio" type="checkbox" ${captured.keepAudioFile ? 'checked' : ''} />
                      <span>Conserver aussi le fichier audio dans <code>_recordings/</code> (réécoutable dans la note)</span>
                    </label>
                  `
                  : ''
              }

              <div class="v2n-actions-row">
                <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary" ${busy ? 'disabled' : ''}>
                  <ds-icon type="ok"></ds-icon>
                  <span>${captured.saving ? 'Enregistrement…' : 'Enregistrer dans le thème'}</span>
                </button>
              </div>
            </form>
          `
          : ''
      }
    </section>
  `;
}

export function renderDictaphoneView(view: DictaphoneViewState): string {
  const isRecording = view.isRecording;
  const isPaused = view.session?.status === 'paused';
  const hasSegments = (view.session?.segments.length ?? 0) > 0;
  const inboxCount = view.status?.inbox_count ?? 0;
  const aiOffline = view.status?.llm_status === 'offline_or_exhausted';

  const quickCommands = [
    `${view.wakeWord} organise dans Theme-A`,
    `${view.wakeWord} nouvelle section Idées`,
    `${view.wakeWord} annule`,
    `${view.wakeWord} termine`,
  ];

  return `
    ${view.captured ? renderPostRecordingWizard(view.captured, view.existingThemes, aiOffline) : ''}

    <section class="v2n-card v2n-dictaphone-hero">
      <button
        id="v2n-record-toggle"
        type="button"
        class="v2n-record-btn ${isRecording ? 'v2n-record-btn--recording' : ''}"
        aria-pressed="${isRecording}"
        aria-label="${isRecording ? "Arrêter l'enregistrement" : 'Démarrer le dictaphone'}"
        ${view.analyzing ? 'disabled' : ''}
      >
        <ds-icon type="${isRecording ? 'stop' : 'play'}"></ds-icon>
      </button>

      <div class="v2n-dictaphone-status">
        <strong class="v2n-dictaphone-title">${
          view.analyzing
            ? 'Analyse & classement via FreeLLMAPI…'
            : isRecording
              ? `Enregistrement en cours — <span id="v2n-record-timer">${formatDuration(view.elapsedSec)}</span>`
              : isPaused
                ? 'Dictée en pause'
                : 'Prêt à enregistrer'
        }</strong>
        <p class="v2n-muted">
          ${
            isRecording
              ? 'Capture micro continue et silencieuse. Clique sur Arrêter (ou Ctrl + Shift + Espace) une fois terminé.'
              : view.audioCaptureSupported
                ? 'Clique sur le bouton ou utilise Ctrl + Shift + Espace pour enregistrer ta voix, puis choisis quoi en faire.'
                : 'Micro indisponible sur cet environnement : saisis tes notes ci-dessous.'
          }
        </p>
      </div>

      ${
        isRecording
          ? `
            <div class="v2n-mic-meter" aria-label="Niveau sonore du microphone">
              <div id="v2n-mic-meter-fill" class="v2n-mic-meter__fill" style="width:8%"></div>
            </div>
            <button id="v2n-stop-explicit" type="button" class="v2n-icon-btn v2n-icon-btn--danger">
              <ds-icon type="stop"></ds-icon>
              <span>Arrêter l'enregistrement</span>
            </button>
          `
          : ''
      }

      ${view.analyzing ? '<ds-loader label="Analyse de la note en cours" show-label></ds-loader>' : ''}

      <div class="v2n-meta-row">
        <ds-badge type="${view.session?.current_theme ? 'info' : 'neutral'}">
          ${
            view.session?.current_theme
              ? `Thème : ${escapeHtml(view.session.current_theme)}`
              : 'Thème : au choix après arrêt'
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
        <ds-badge type="neutral">Stockage local : Git Markdown</ds-badge>
      </div>

      ${
        view.lastError
          ? `<ds-alert type="error" heading="Erreur dictaphone">${escapeHtml(view.lastError)}</ds-alert>`
          : ''
      }
    </section>

    <section class="v2n-card v2n-stack">
      <div class="v2n-list-header">
        <h2 class="v2n-h2">Saisie texte rapide</h2>
        <span class="v2n-muted">Sans micro ou pour pré-définir un thème</span>
      </div>
      <form id="v2n-utterance-form" class="v2n-inline-form">
        <ds-field label="Texte ou commande vocale">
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

      <div class="v2n-chip-row" aria-label="Commandes rapides">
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
                <span>Traiter cette saisie…</span>
              </button>
            </div>
          `
          : ''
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

  container.querySelector<HTMLButtonElement>('#v2n-stop-explicit')?.addEventListener('click', () => {
    handlers.onToggleRecord();
  });

  container.querySelectorAll<HTMLButtonElement>('[data-open-settings]').forEach((btn) => {
    btn.addEventListener('click', () => handlers.onOpenSettings());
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
      handlers.onFinishToWizard();
    });

  container
    .querySelector<HTMLButtonElement>('#v2n-process-inbox')
    ?.addEventListener('click', () => {
      handlers.onProcessInbox();
    });

  container
    .querySelector<HTMLButtonElement>('#v2n-discard-capture')
    ?.addEventListener('click', () => {
      handlers.onDiscardCaptured();
    });

  container
    .querySelector<HTMLButtonElement>('#v2n-capture-raw-btn')
    ?.addEventListener('click', () => {
      handlers.onChooseRawStore();
    });

  container
    .querySelector<HTMLButtonElement>('#v2n-capture-ai-btn')
    ?.addEventListener('click', () => {
      handlers.onCleanWithAi();
    });

  container
    .querySelector<HTMLButtonElement>('#v2n-capture-agent-btn')
    ?.addEventListener('click', () => {
      handlers.onAutoOrganizeAgent();
    });

  container
    .querySelector<HTMLSelectElement>('#v2n-capture-theme-select')
    ?.addEventListener('change', (ev) => {
      const sel = ev.currentTarget as HTMLSelectElement;
      const titleInput = container.querySelector<HTMLInputElement>('#v2n-capture-title');
      const bodyInput = container.querySelector<HTMLTextAreaElement>('#v2n-capture-body');
      const keepAudio = container.querySelector<HTMLInputElement>('#v2n-capture-keep-audio');
      const patch: Partial<CapturedRecordingDraft> = { selectedTheme: sel.value };
      if (titleInput) patch.title = titleInput.value;
      if (bodyInput) patch.cleanedMarkdown = bodyInput.value;
      if (keepAudio) patch.keepAudioFile = keepAudio.checked;
      handlers.onUpdateCapturedDraft(patch);
    });

  container
    .querySelector<HTMLFormElement>('#v2n-store-capture-form')
    ?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const select = container.querySelector<HTMLSelectElement>('#v2n-capture-theme-select');
      const newThemeInput = container.querySelector<HTMLInputElement>('#v2n-capture-new-theme');
      const titleInput = container.querySelector<HTMLInputElement>('#v2n-capture-title');
      const bodyInput = container.querySelector<HTMLTextAreaElement>('#v2n-capture-body');
      const keepAudio = container.querySelector<HTMLInputElement>('#v2n-capture-keep-audio');

      const chosenTheme =
        !select || select.value === '__new__'
          ? (newThemeInput?.value.trim() ?? '')
          : select.value.trim();

      handlers.onStoreCaptured({
        theme: chosenTheme,
        title: titleInput?.value.trim() || 'Note vocale',
        markdownBody: bodyInput?.value ?? '',
        keepAudioFile: keepAudio ? keepAudio.checked : true,
      });
    });
}
