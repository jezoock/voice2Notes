import { Component, Element, Method } from '@stencil/core';
import { listen } from '@tauri-apps/api/event';
import { isTauriRuntime, openExternalUrl } from '../../services/tauri-bridge';
import {
  bootstrapStore,
  cycleTheme,
  getStoreState,
  getThemeLabel,
  openNoteInExplorer,
  refreshConfigAndUsage,
  refreshLlmUsage,
  refreshProposals,
  resolveConfirmModal,
  setActiveView,
  setTheme,
  setThemeFamily,
  setThemeVariant,
  showToast,
  subscribeStore,
  toggleRail,
  triggerSyncNow,
  type SharedAppState,
  type ThemeFamily,
  type ThemeId,
  type ThemeVariant,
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
  async setThemeFamily(family: ThemeFamily): Promise<void> {
    setThemeFamily(family);
    const current = getStoreState().theme;
    showToast(`Thème activé : ${getThemeLabel(current)}`);
  }

  @Method()
  async setThemeVariant(variant: ThemeVariant): Promise<void> {
    setThemeVariant(variant);
    const current = getStoreState().theme;
    showToast(`Déclinaison activée : ${getThemeLabel(current)}`);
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

  private matchesShortcut(ev: KeyboardEvent, shortcutStr: string): boolean {
    const parts = shortcutStr
      .split('+')
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    if (parts.length === 0) return false;
    const needCtrl = parts.includes('ctrl') || parts.includes('control');
    const needShift = parts.includes('shift') || parts.includes('maj');
    const needAlt = parts.includes('alt') || parts.includes('option');
    const needMeta = parts.includes('super') || parts.includes('meta') || parts.includes('cmd') || parts.includes('win');
    if (ev.ctrlKey !== needCtrl || ev.shiftKey !== needShift || ev.altKey !== needAlt || ev.metaKey !== needMeta) {
      return false;
    }
    const keyPart = parts.find(
      (p) => !['ctrl', 'control', 'shift', 'maj', 'alt', 'option', 'super', 'meta', 'cmd', 'win'].includes(p),
    );
    if (!keyPart) return false;
    if (keyPart === 'space' || keyPart === 'espace') {
      return ev.code === 'Space' || ev.key === ' ';
    }
    return ev.key.toLowerCase() === keyPart || ev.code.toLowerCase() === `key${keyPart}`;
  }

  private handleKeydown(ev: KeyboardEvent): void {
    const activeTag = (ev.target as HTMLElement | null)?.tagName;
    const isEditingField =
      activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
    const configuredShortcut =
      getStoreState().config?.desktop?.dictaphone_shortcut?.trim() || 'Ctrl+Shift+Space';
    if (!isEditingField && this.matchesShortcut(ev, configuredShortcut)) {
      ev.preventDefault();
      void this.toggleRecord();
      return;
    }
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
      const dotState = s.syncing ? 'syncing' : s.syncStatus;
      const dotTitle = s.syncing ? 'Synchronisation en cours…' : s.syncStatusMessage;
      dot.dataset.state = dotState;
      dot.title = dotTitle;
      syncTrigger?.setAttribute('label', `Synchroniser les sources — ${dotTitle}`);
    }

    const aiBtn = this.el.querySelector<HTMLDsTriggerElement>('#v2n-ai-status-btn');
    const aiDot = this.el.querySelector<HTMLElement>('#v2n-ai-status-dot');
    if (aiDot) {
      const enabled =
        s.status?.llm_enabled_sources ??
        (s.config?.llm.external_sources ?? []).filter((x) => x.enabled).length;
      const ready = s.status?.llm_ready_sources ?? 0;
      let aiState: 'error' | 'warning' | 'ok' = 'error';
      let aiTitle = 'Sources IA : aucune disponible';
      if (enabled > 0 && ready >= enabled) {
        aiState = 'ok';
        aiTitle = `Sources IA : toutes disponibles (${ready}/${enabled})`;
      } else if (ready > 0) {
        aiState = 'warning';
        aiTitle = `Sources IA : partiellement disponibles (${ready}/${enabled})`;
      } else if (enabled > 0) {
        aiState = 'error';
        aiTitle = `Sources IA : aucune joignable (0/${enabled})`;
      }
      aiDot.dataset.state = aiState;
      aiDot.title = aiTitle;
      aiBtn?.setAttribute('data-ai-state', aiState);
      aiBtn?.setAttribute('label', aiTitle);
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
