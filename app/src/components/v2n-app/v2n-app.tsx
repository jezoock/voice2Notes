import { Component, Element, Method } from '@stencil/core';
import { listen } from '@tauri-apps/api/event';
import { isTauriRuntime, openExternalUrl } from '../../services/tauri-bridge';
import {
  bootstrapStore,
  cycleTheme,
  getThemeLabel,
  openNoteInExplorer,
  refreshConfigAndUsage,
  refreshLlmUsage,
  refreshProposals,
  resolveConfirmModal,
  setActiveView,
  setTheme,
  showToast,
  subscribeStore,
  toggleRail,
  triggerSyncNow,
  type SharedAppState,
  type ThemeId,
  type ViewId,
} from '../../state/app-store';

/**
 * Composant racine centralisant toutes les actions transverses de voice2Notes.
 * Tous les `<ds-trigger target="#v2n-app" action="...">` du layout (ou d'un thème
 * alternatif) invoquent ces méthodes publiques `@Method()` sans couplage JS.
 */
@Component({
  tag: 'v2n-app',
  shadow: false,
})
export class V2nApp {
  @Element() el!: HTMLElement;

  private unsubscribe?: () => void;
  private boundKeydown = (ev: KeyboardEvent) => this.handleKeydown(ev);
  private boundModalClose = () => resolveConfirmModal(false);

  componentDidLoad(): void {
    this.el
      .querySelector('#v2n-confirm-modal')
      ?.addEventListener('modalClose', this.boundModalClose);
    this.unsubscribe = subscribeStore((s) => this.syncShell(s));
    window.addEventListener('keydown', this.boundKeydown);
    void bootstrapStore();
    void this.wireTauriEvents();
  }

  disconnectedCallback(): void {
    this.unsubscribe?.();
    this.el
      .querySelector('#v2n-confirm-modal')
      ?.removeEventListener('modalClose', this.boundModalClose);
    window.removeEventListener('keydown', this.boundKeydown);
  }

  // ==========================================================================
  // Actions centralisées invocables par <ds-trigger target="#v2n-app" action="...">
  // ==========================================================================

  @Method()
  async navigate(view: ViewId): Promise<void> {
    setActiveView(view);
  }

  @Method()
  async toggleSidebar(): Promise<void> {
    const sidebar = this.el.querySelector<HTMLDsSidebarElement>('#v2n-sidebar');
    await sidebar?.toggle();
  }

  @Method()
  async toggleRail(): Promise<void> {
    toggleRail();
  }

  @Method()
  async setTheme(theme: ThemeId): Promise<void> {
    setTheme(theme);
    showToast(`Thème activé : ${getThemeLabel(theme)}`);
  }

  @Method()
  async cycleTheme(): Promise<void> {
    cycleTheme();
    const current = document.documentElement.getAttribute('data-theme') as ThemeId | null;
    if (current) showToast(`Thème : ${getThemeLabel(current)}`);
  }

  @Method()
  async syncNow(): Promise<void> {
    await triggerSyncNow();
  }

  @Method()
  async openNote(relPath: string): Promise<void> {
    openNoteInExplorer(relPath);
  }

  @Method()
  async openExternal(url: string): Promise<void> {
    try {
      await openExternalUrl(url);
    } catch (err) {
      showToast(`Impossible d'ouvrir le lien : ${String(err)}`, 'error');
    }
  }

  @Method()
  async confirmOk(): Promise<void> {
    resolveConfirmModal(true);
  }

  @Method()
  async confirmCancel(): Promise<void> {
    resolveConfirmModal(false);
  }

  @Method()
  async reloadConfig(): Promise<void> {
    await refreshConfigAndUsage();
  }

  @Method()
  async refreshProposals(): Promise<void> {
    await refreshProposals();
  }

  @Method()
  async refreshUsage(): Promise<void> {
    await refreshLlmUsage();
    showToast('Consommation actualisée');
  }

  @Method()
  async toggleRecord(): Promise<void> {
    setActiveView('dictaphone');
    window.dispatchEvent(new CustomEvent('v2n:toggle-record'));
  }

  // ==========================================================================
  // Raccourcis système & synchronisation de la coquille HTML déclarative
  // ==========================================================================

  private async wireTauriEvents(): Promise<void> {
    if (!isTauriRuntime()) return;
    try {
      await listen('voice2notes://toggle-dictation', () => {
        void this.toggleRecord();
      });
      await listen<string>('voice2notes://utterance', (event) => {
        if (event.payload) {
          window.dispatchEvent(new CustomEvent('v2n:utterance', { detail: event.payload }));
        }
      });
    } catch (err) {
      console.warn('Écouteurs Tauri globaux indisponibles :', err);
    }
  }

  private handleKeydown(ev: KeyboardEvent): void {
    if (!(ev.ctrlKey || ev.metaKey)) return;
    const key = ev.key.toLowerCase();
    if (key === 'k') {
      ev.preventDefault();
      setActiveView('explorer');
      window.dispatchEvent(new CustomEvent('v2n:focus-search'));
    } else if (key === 's') {
      const form = document.querySelector<HTMLFormElement>('#v2n-note-editor-form');
      if (form && !form.closest('[hidden]')) {
        ev.preventDefault();
        form.requestSubmit();
      }
    }
  }

  private syncShell(s: SharedAppState): void {
    this.el.classList.toggle('v2n-rail-collapsed', s.railCollapsed);

    this.el.querySelectorAll<HTMLElement>('[data-view-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.viewPanel !== s.activeView;
    });

    const syncTrigger = this.el.querySelector<HTMLDsTriggerElement>('#v2n-quick-sync');
    if (syncTrigger) syncTrigger.disabled = s.syncing;
    const syncLabel = this.el.querySelector<HTMLElement>('#v2n-quick-sync-label');
    if (syncLabel) syncLabel.textContent = s.syncing ? 'Sync…' : 'Sync';

    const dot = this.el.querySelector<HTMLElement>('#v2n-sync-status');
    if (dot) {
      const aiOffline =
        s.status?.llm_status === 'offline_or_exhausted' &&
        (s.config?.llm.external_sources ?? []).some((x) => x.enabled);
      let dotState: string = s.syncStatus;
      let dotTitle = s.syncStatusMessage;
      if (s.syncing) {
        dotState = 'syncing';
        dotTitle = 'Synchronisation en cours…';
      } else if (aiOffline && dotState !== 'error') {
        dotState = 'warning';
        dotTitle = `${dotTitle} · Aucune source IA joignable`;
      }
      dot.dataset.state = dotState;
      dot.title = dotTitle;
      syncTrigger?.setAttribute('label', `Synchroniser les sources — ${dotTitle}`);
    }

    const conflictsTrigger = this.el.querySelector<HTMLElement>('#v2n-conflicts-trigger');
    const conflictsBadge = this.el.querySelector<HTMLDsBadgeElement>('#v2n-conflicts-badge');
    if (conflictsTrigger) conflictsTrigger.hidden = s.conflicts.length === 0;
    if (conflictsBadge && s.conflicts.length > 0) {
      conflictsBadge.count = s.conflicts.length;
      conflictsBadge.label = `${s.conflicts.length} conflit(s)`;
    }

    const proposalsTrigger = this.el.querySelector<HTMLElement>('#v2n-proposals-trigger');
    const proposalsBadge = this.el.querySelector<HTMLDsBadgeElement>('#v2n-proposals-badge');
    if (proposalsTrigger) proposalsTrigger.hidden = s.proposals.length === 0;
    if (proposalsBadge && s.proposals.length > 0) {
      proposalsBadge.count = s.proposals.length;
      proposalsBadge.label = `${s.proposals.length} proposition(s)`;
    }
  }
}
