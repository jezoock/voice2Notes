import { Component, Prop, State, h } from '@stencil/core';
import { subscribeStore, type ViewId } from '../../state/app-store';

@Component({
  tag: 'v2n-nav',
  shadow: false,
})
export class V2nNav {
  @Prop() compact = false;

  @State() activeView: ViewId = 'dictaphone';
  @State() pendingCount = 0;
  @State() conflictCount = 0;

  private unsubscribe?: () => void;

  connectedCallback(): void {
    this.unsubscribe = subscribeStore((s) => {
      this.activeView = s.activeView;
      this.pendingCount = s.proposals.length;
      this.conflictCount = s.conflicts.length;
    });
  }

  disconnectedCallback(): void {
    this.unsubscribe?.();
  }

  render() {
    const items: Array<{ id: ViewId; icon: string; label: string; shortLabel: string }> = [
      { id: 'dictaphone', icon: 'play', label: 'Dictaphone', shortLabel: 'Dicter' },
      {
        id: 'proposals',
        icon: 'ok-circle',
        label: this.pendingCount > 0 ? `Propositions IA (${this.pendingCount})` : 'Propositions IA',
        shortLabel: this.pendingCount > 0 ? `Valider (${this.pendingCount})` : 'Valider',
      },
      {
        id: 'explorer',
        icon: 'folder',
        label: this.conflictCount > 0 ? `Explorateur (${this.conflictCount}!)` : 'Explorateur',
        shortLabel: 'Notes',
      },
      { id: 'assistant', icon: 'chat', label: 'Assistant & Automations', shortLabel: 'Assistant' },
      { id: 'settings', icon: 'cog', label: 'Paramètres', shortLabel: 'Réglages' },
    ];

    if (this.compact) {
      return (
        <nav class="v2n-bottom-tabs" aria-label="Navigation rapide">
          {items.map((item) => (
            <ds-trigger
              key={item.id}
              target="#v2n-app"
              action={`navigate:${JSON.stringify([item.id])}`}
              type="control"
              class="v2n-bottom-tabs__btn"
              aria-current={this.activeView === item.id ? 'page' : undefined}
            >
              <ds-icon type={item.icon}></ds-icon>
              <span>{item.shortLabel}</span>
            </ds-trigger>
          ))}
        </nav>
      );
    }

    return (
      <nav class="v2n-nav-list" aria-label="Vues principales">
        {items.map((item) => (
          <ds-trigger
            key={item.id}
            target="#v2n-app"
            action={`navigate:${JSON.stringify([item.id])}`}
            type="control"
            class="v2n-nav-item"
            aria-current={this.activeView === item.id ? 'page' : undefined}
          >
            <ds-icon type={item.icon}></ds-icon>
            <span>{item.label}</span>
          </ds-trigger>
        ))}
      </nav>
    );
  }
}
