import 'dot-stash/dist/css/default.css';
import './styles/main.scss';
import type {} from 'dot-stash';
import { defineCustomElements } from 'dot-stash/loader';
import {
  getAppStatus,
  previewVoiceUtterance,
  type AppStatus,
  type RouterAvailability,
} from './services/tauri-bridge';

defineCustomElements();

type ViewId = 'dictaphone' | 'proposals' | 'explorer' | 'settings';

interface AppState {
  activeView: ViewId;
  recording: boolean;
  detectedTheme: string | null;
  wakeWord: string;
  transcriptLines: string[];
  status: AppStatus | null;
}

const state: AppState = {
  activeView: 'dictaphone',
  recording: false,
  detectedTheme: null,
  wakeWord: 'Application',
  transcriptLines: [],
  status: null,
};

function badgeForAvailability(avail: RouterAvailability): {
  type: 'success' | 'warning' | 'error';
  text: string;
} {
  switch (avail) {
    case 'primary_local_ready':
      return { type: 'success', text: 'IA : Local' };
    case 'backup_server_active':
      return { type: 'warning', text: 'IA : Backup' };
    case 'offline_or_exhausted':
      return { type: 'error', text: 'IA : Hors-ligne' };
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function showToast(message: string): void {
  const toaster = document.querySelector<HTMLDsToasterElement>('#v2n-toaster');
  if (!toaster) return;
  toaster.messages = [message];
  void toaster.displayToast();
}

function renderActiveView(): string {
  switch (state.activeView) {
    case 'dictaphone':
      return `
        <section class="v2n-card v2n-dictaphone-hero">
          <button
            id="v2n-record-toggle"
            type="button"
            class="v2n-record-btn ${state.recording ? 'v2n-record-btn--recording' : ''}"
            aria-pressed="${state.recording}"
            aria-label="${state.recording ? 'Arrêter la dictée' : 'Démarrer le dictaphone'}"
          >
            <ds-icon type="${state.recording ? 'stop' : 'play'}"></ds-icon>
          </button>
          <div>
            <strong>${state.recording ? 'Écoute active…' : 'Prêt à dicter'}</strong>
            <p class="v2n-muted">
              Exemple : « ${escapeHtml(state.wakeWord)} organise dans Thème A » puis « ${escapeHtml(state.wakeWord)} termine ».
            </p>
          </div>
          <div class="v2n-meta-row">
            <ds-badge type="${state.detectedTheme ? 'info' : 'neutral'}">
              ${state.detectedTheme ? `Thème : ${escapeHtml(state.detectedTheme)}` : 'Thème : auto'}
            </ds-badge>
            <ds-badge type="neutral">Stockage : Git Markdown</ds-badge>
          </div>
        </section>

        <section class="v2n-card v2n-stack">
          <ds-field label="Simulateur de segment vocal (Phase 0)">
            <input
              id="v2n-utterance-input"
              type="text"
              placeholder="Application organise dans Thème A"
            />
          </ds-field>
          <div>
            <button id="v2n-utterance-test" type="button" class="v2n-icon-btn v2n-icon-btn--primary">
              <ds-icon type="ok"></ds-icon>
              <span>Tester le parseur</span>
            </button>
          </div>
          ${
            state.transcriptLines.length > 0
              ? `<div class="v2n-stack">${state.transcriptLines
                  .map((line) => `<div>${escapeHtml(line)}</div>`)
                  .join('')}</div>`
              : '<p class="v2n-muted">Aucun segment dicté dans cette session.</p>'
          }
        </section>
      `;

    case 'proposals':
      return `
        <section class="v2n-card v2n-stack">
          <ds-alert type="info" heading="Validation avant classement">
            Les propositions de nettoyage et d'organisation générées par FreeLLMAPI apparaîtront ici
            avec leur diff avant écriture et commit dans le dépôt Git.
          </ds-alert>
          <p class="v2n-muted">Aucune proposition en attente (File _inbox : ${state.status?.inbox_count ?? 0}).</p>
        </section>
      `;

    case 'explorer':
      return `
        <section class="v2n-card v2n-stack">
          <ds-breadcrumb label="Chemin du dépôt">
            <ol>
              <li><a href="#explorer">vault</a></li>
              <li><span aria-current="page">racine</span></li>
            </ol>
          </ds-breadcrumb>
          <ds-alert type="info" heading="Explorateur Git Markdown (Lot 1.1 & 1.5)">
            Création, édition, déplacement et suppression manuelle des dossiers et documents Markdown
            avec historique Git.
          </ds-alert>
        </section>
      `;

    case 'settings':
      return `
        <section class="v2n-card v2n-stack">
          <ds-panel type="collapsible" expanded>
            <span slot="title">FreeLLMAPI — Instance Primaire (Téléphone)</span>
            <div class="v2n-stack">
              <ds-field label="URL locale">
                <input type="url" value="http://127.0.0.1:3001/v1" />
              </ds-field>
              <ds-field label="Stratégie par défaut">
                <input type="text" value="auto:smart" />
              </ds-field>
            </div>
          </ds-panel>

          <ds-panel type="collapsible" expanded>
            <span slot="title">FreeLLMAPI — Instance Backup (Serveur distant)</span>
            <div class="v2n-stack">
              <ds-toggle type="switch" name="backup-enabled">
                Activer la bascule automatique si les tokens locaux sont épuisés
              </ds-toggle>
              <ds-field label="URL serveur backup (HTTPS / Tailscale)">
                <input type="url" placeholder="https://freellm.mon-serveur.ts.net/v1" />
              </ds-field>
            </div>
          </ds-panel>

          <ds-panel type="collapsible">
            <span slot="title">Stockage Git & Backends de backup</span>
            <div class="v2n-stack">
              <p class="v2n-muted">Mode par défaut : Local + Git Remote. Backups optionnels : FTP/SFTP, Google Drive.</p>
            </div>
          </ds-panel>
        </section>
      `;
  }
}

function render(): void {
  const root = document.querySelector<HTMLDivElement>('#app');
  if (!root) return;

  const badge = badgeForAvailability(state.status?.llm_status ?? 'primary_local_ready');

  root.innerHTML = `
    <div class="v2n-shell">
      <header class="v2n-topbar">
        <ds-title-bar>
          <button id="v2n-menu-btn" slot="before" type="button" class="v2n-icon-btn" aria-label="Ouvrir le menu">
            <ds-icon type="menu"></ds-icon>
          </button>
          <strong>voice2Notes</strong>
          <div slot="after" class="v2n-topbar__actions">
            <ds-badge type="${badge.type}">${badge.text}</ds-badge>
          </div>
        </ds-title-bar>
      </header>

      <ds-sidebar id="v2n-sidebar" h-pos="left" label="Navigation voice2Notes">
        <nav class="v2n-sidebar-nav" aria-label="Vues principales">
          <button type="button" class="v2n-sidebar-nav__item" data-view="dictaphone" ${state.activeView === 'dictaphone' ? 'aria-current="page"' : ''}>
            <ds-icon type="play"></ds-icon><span>Dictaphone</span>
          </button>
          <button type="button" class="v2n-sidebar-nav__item" data-view="proposals" ${state.activeView === 'proposals' ? 'aria-current="page"' : ''}>
            <ds-icon type="ok-circle"></ds-icon><span>Propositions IA</span>
          </button>
          <button type="button" class="v2n-sidebar-nav__item" data-view="explorer" ${state.activeView === 'explorer' ? 'aria-current="page"' : ''}>
            <ds-icon type="folder"></ds-icon><span>Explorateur</span>
          </button>
          <button type="button" class="v2n-sidebar-nav__item" data-view="settings" ${state.activeView === 'settings' ? 'aria-current="page"' : ''}>
            <ds-icon type="cog"></ds-icon><span>Paramètres</span>
          </button>
        </nav>
      </ds-sidebar>

      <main class="v2n-main">
        ${renderActiveView()}
      </main>

      <nav class="v2n-bottom-tabs" aria-label="Navigation rapide">
        <button type="button" class="v2n-bottom-tabs__btn" data-view="dictaphone" ${state.activeView === 'dictaphone' ? 'aria-current="page"' : ''}>
          <ds-icon type="play"></ds-icon><span>Dicter</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="proposals" ${state.activeView === 'proposals' ? 'aria-current="page"' : ''}>
          <ds-icon type="ok-circle"></ds-icon><span>Valider</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="explorer" ${state.activeView === 'explorer' ? 'aria-current="page"' : ''}>
          <ds-icon type="folder"></ds-icon><span>Notes</span>
        </button>
        <button type="button" class="v2n-bottom-tabs__btn" data-view="settings" ${state.activeView === 'settings' ? 'aria-current="page"' : ''}>
          <ds-icon type="cog"></ds-icon><span>Réglages</span>
        </button>
      </nav>

      <ds-toaster id="v2n-toaster" position="bottom,right" closing-delay="4500"></ds-toaster>
    </div>
  `;

  bindEvents();
}

function bindEvents(): void {
  const menuBtn = document.querySelector<HTMLButtonElement>('#v2n-menu-btn');
  const sidebar = document.querySelector<HTMLDsSidebarElement>('#v2n-sidebar');
  menuBtn?.addEventListener('click', () => {
    void sidebar?.toggle();
  });

  document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.view as ViewId | undefined;
      if (target) {
        state.activeView = target;
        void sidebar?.hide();
        render();
      }
    });
  });

  const recBtn = document.querySelector<HTMLButtonElement>('#v2n-record-toggle');
  recBtn?.addEventListener('click', () => {
    state.recording = !state.recording;
    render();
    showToast(state.recording ? 'Mode dictaphone démarré' : 'Dictée arrêtée');
  });

  const testBtn = document.querySelector<HTMLButtonElement>('#v2n-utterance-test');
  const input = document.querySelector<HTMLInputElement>('#v2n-utterance-input');
  testBtn?.addEventListener('click', () => {
    const raw = input?.value.trim() ?? '';
    if (!raw) return;
    void previewVoiceUtterance(raw, state.wakeWord).then((res) => {
      if (res.kind === 'command' && res.command) {
        if (res.command.type === 'set_theme' && res.command.value) {
          state.detectedTheme = res.command.value;
          render();
          showToast(`Commande détectée : Thème "${res.command.value}"`);
        } else if (res.command.type === 'stop_and_process') {
          state.recording = false;
          render();
          showToast('Commande détectée : Fin de note et analyse IA');
        } else {
          showToast(`Commande détectée : ${res.command.type}`);
        }
      } else if (res.text) {
        state.transcriptLines.push(res.text);
        render();
      }
    });
  });
}

async function bootstrap(): Promise<void> {
  state.status = await getAppStatus();
  render();
}

void bootstrap();
