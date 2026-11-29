import type { JSX as DotStashJSX } from 'dot-stash';

declare module '@stencil/core' {
  export namespace JSX {
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface IntrinsicElements extends DotStashJSX.IntrinsicElements {}
  }
}
