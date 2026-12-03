import { Component, Method, State, h } from '@stencil/core';
import {
  clearDebugEntries,
  getDebugEntries,
  installConsoleCapture,
  subscribeDebug,
  type DebugEntry,
} from '../../services/debug-log';

type DebugFilter = 'all' | 'console' | 'api';

/**
 * Fenêtre de debug plein écran : console JS capturée + appels API (invoke Tauri).
 * Ouverte/fermée via `<ds-trigger target="#v2n-debug" action="toggle">`.
 */
@Component({
  tag: 'v2n-debug',
  shadow: false,
})
export class V2nDebug {
  @State() shown = false;
  @State() entries: DebugEntry[] = [];
  @State() filter: DebugFilter = 'all';

  private unsubscribe?: () => void;

  connectedCallback(): void {
    installConsoleCapture();
    this.entries = getDebugEntries();
    this.unsubscribe = subscribeDebug(() => {
      if (this.shown) this.entries = getDebugEntries();
    });
  }

  disconnectedCallback(): void {
    this.unsubscribe?.();
  }

  @Method()
  async toggle(): Promise<void> {
    this.shown = !this.shown;
    if (this.shown) this.entries = getDebugEntries();
  }

  @Method()
  async close(): Promise<void> {
    this.shown = false;
  }

  @Method()
  async clear(): Promise<void> {
    clearDebugEntries();
    this.entries = [];
  }

  @Method()
  async setFilter(filter: DebugFilter): Promise<void> {
    this.filter = filter;
  }

  render() {
    const visible = this.entries
      .filter((e) => this.filter === 'all' || e.kind === this.filter)
      .slice()
      .reverse();
    const filters: Array<[DebugFilter, string]> = [
      ['all', 'Tout'],
      ['console', 'Console JS'],
      ['api', 'Appels API'],
    ];

    return (
      <ds-modal
        id="v2n-debug-modal"
        overlay
        label="Debug"
        shown={this.shown}
        onModalClose={() => {
          this.shown = false;
        }}
      >
        <div class="v2n-debug">
          <div class="v2n-debug__header">
            <div class="v2n-debug__title-group">
              <ds-title block>
                <h2>Debug</h2>
              </ds-title>
              <span class="v2n-muted">{visible.length} entrée(s)</span>
            </div>

            <div class="v2n-debug__toolbar">
              <div class="v2n-actions-row">
                {filters.map(([key, label]) => (
                  <ds-trigger
                    key={key}
                    target="#v2n-debug"
                    action={`setFilter:${JSON.stringify([key])}`}
                    type="button"
                    mods={this.filter === key ? 'sm,stl-1' : 'sm,stl-3'}
                  >
                    {label}
                  </ds-trigger>
                ))}
                <ds-trigger target="#v2n-debug" action="clear" type="button" mods="sm,stl-3">
                  <ds-icon type="trash"></ds-icon>
                  <span>Vider</span>
                </ds-trigger>
              </div>
              <ds-trigger
                target="#v2n-debug"
                action="close"
                type="button"
                mods="sm,stl-3"
                label="Fermer la fenêtre de debug"
                class="v2n-debug__close"
              >
                <ds-icon type="cancel"></ds-icon>
              </ds-trigger>
            </div>
          </div>

          <div class="v2n-debug__log" role="log" aria-live="off">
            {visible.length === 0 ? (
              <p class="v2n-muted">Aucune entrée enregistrée.</p>
            ) : (
              visible.map((e) => (
                <div class={`v2n-debug__row v2n-debug__row--${e.level}`} key={e.id}>
                  <span class="v2n-debug__time">{e.at}</span>
                  <span class="v2n-debug__kind">{e.kind === 'api' ? 'API' : 'JS'}</span>
                  <span class="v2n-debug__msg">
                    {e.message}
                    {e.durationMs !== undefined ? ` (${e.durationMs} ms)` : ''}
                    {e.detail ? <small>{e.detail}</small> : null}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </ds-modal>
    );
  }
}
