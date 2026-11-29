import { Component, Element, Host, State, h } from '@stencil/core';
import { listen } from '@tauri-apps/api/event';
import { isTauriRuntime } from '../../services/tauri-bridge';
import {
  badgeForAvailability,
  bootstrapStore,
  resolveConfirmModal,
  setActiveView,
  subscribeStore,
  toggleRail,
  toggleTheme,
  triggerSyncNow,
  type SharedAppState,
} from '../../state/app-store';

@Component({
  tag: 'v2n-app',
  shadow: false,
})
export class V2nApp {
  @Element() el!: HTMLElement;
  @State() railCollapsed = false;

  private unsubscribe?: () => void;
  private boundKeydown = (ev: KeyboardEvent) => this.handleKeydown(ev);

  componentDidLoad(): void {
    this.wireShellControls();
    this.unsubscribe = subscribeStore((s) => this.syncShell(s));
    window.addEventListener('keydown', this.boundKeydown);
    void bootstrapStore();
    void this.wireTauriEvents();
  }

  disconnectedCallback(): void {
    this.unsubscribe?.();
    window.removeEventListener('keydown', this.boundKeydown);
  }

  private wireShellControls(): void {
    const sidebar = this.el.querySelector<HTMLDsSidebarElement>('#v2n-sidebar');
    this.el.querySelector('#v2n-menu-btn')?.addEventListener('click', () => {
      void sidebar?.toggle();
    });

    this.el.querySelector('#v2n-rail-toggle')?.addEventListener('click', () => {
      toggleRail();
    });

    this.el.querySelector('#v2n-theme-toggle')?.addEventListener('click', () => {
      toggleTheme();
    });

    this.el.querySelector('#v2n-quick-sync')?.addEventListener('click', () => {
      void triggerSyncNow();
    });

    this.el.querySelector('#v2n-llm-status-btn')?.addEventListener('click', () => {
      setActiveView('settings');
    });

    this.el.querySelector('#v2n-confirm-cancel')?.addEventListener('click', () => {
      resolveConfirmModal(false);
    });

    this.el.querySelector('#v2n-confirm-ok')?.addEventListener('click', () => {
      resolveConfirmModal(true);
    });

    this.el.querySelector('#v2n-confirm-modal')?.addEventListener('modalClose', () => {
      resolveConfirmModal(false);
    });
  }

  private async wireTauriEvents(): Promise<void> {
    if (!isTauriRuntime()) return;
    try {
      await listen('voice2notes://toggle-dictation', () => {
        setActiveView('dictaphone');
        window.dispatchEvent(new CustomEvent('v2n:toggle-record'));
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
    this.railCollapsed = s.railCollapsed;

    this.el.querySelectorAll<HTMLElement>('[data-view-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.viewPanel !== s.activeView;
    });

    const themeLabel = this.el.querySelector<HTMLElement>('#v2n-theme-label');
    if (themeLabel) themeLabel.textContent = s.theme === 'dark' ? 'Clair' : 'Sombre';

    const syncTrigger = this.el.querySelector<HTMLDsTriggerElement>('#v2n-quick-sync');
    if (syncTrigger) syncTrigger.disabled = s.syncing;
    const syncLabel = this.el.querySelector<HTMLElement>('#v2n-quick-sync-label');
    if (syncLabel) syncLabel.textContent = s.syncing ? 'Sync…' : 'Sync';

    const badge = badgeForAvailability(s.status?.llm_status ?? null);
    const llmBadge = this.el.querySelector<HTMLDsBadgeElement>('#v2n-llm-badge');
    if (llmBadge) {
      llmBadge.type = badge.type;
      llmBadge.textContent = badge.text;
    }

    const conflictsBadge = this.el.querySelector<HTMLDsBadgeElement>('#v2n-conflicts-badge');
    if (conflictsBadge) {
      conflictsBadge.hidden = s.conflicts.length === 0;
      if (s.conflicts.length > 0) {
        conflictsBadge.count = s.conflicts.length;
        conflictsBadge.label = `${s.conflicts.length} conflit(s)`;
      }
    }

    const proposalsBadge = this.el.querySelector<HTMLDsBadgeElement>('#v2n-proposals-badge');
    if (proposalsBadge) {
      proposalsBadge.hidden = s.proposals.length === 0;
      if (s.proposals.length > 0) {
        proposalsBadge.count = s.proposals.length;
        proposalsBadge.label = `${s.proposals.length} proposition(s)`;
      }
    }
  }

  render() {
    return <Host class={{ 'v2n-rail-collapsed': this.railCollapsed }} />;
  }
}
