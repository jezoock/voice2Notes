import { Config } from '@stencil/core';
import { sass } from '@stencil/sass';

export const config: Config = {
  namespace: 'voice2notes',
  srcDir: 'src',
  tsconfig: 'tsconfig.json',
  plugins: [
    sass({
      includePaths: ['node_modules'],
    }),
  ],
  devServer: {
    port: 1420,
    openBrowser: false,
  },
  outputTargets: [
    {
      type: 'www',
      dir: 'dist',
      serviceWorker: null,
      // scripts/build-css.mjs écrit dist/css/{dark,light}.css avant stencil build
      empty: false,
      copy: [
        {
          src: '../node_modules/dot-stash/dist/dot-stash',
          dest: 'dot-stash',
        },
      ],
    },
  ],
};
