import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const host = process.env.TAURI_DEV_HOST;
const appDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Copie le build navigateur Stencil de dot-stash (`dist/dot-stash/`) dans `public/dot-stash/`
 * pour que les chunks lazy `p-*.entry.js` soient servis intacts en dev et embarqués dans `dist/`
 * (indispensable pour l'hydratation complète des composants `<ds-*>` sous Tauri WebView2).
 */
function copyDotStashRuntime(): Plugin {
  const syncRuntime = () => {
    const src = path.resolve(appDir, 'node_modules/dot-stash/dist/dot-stash');
    const dest = path.resolve(appDir, 'public/dot-stash');
    if (!fs.existsSync(src)) {
      throw new Error(`Runtime dot-stash introuvable : ${src}`);
    }
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
  };

  return {
    name: 'voice2notes-copy-dot-stash',
    configResolved() {
      syncRuntime();
    },
  };
}

export default defineConfig({
  clearScreen: false,
  plugins: [copyDotStashRuntime()],
  css: {
    preprocessorOptions: {
      scss: {
        loadPaths: [path.resolve(appDir, 'node_modules')],
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: 'ws',
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  build: {
    target: ['es2022', 'chrome105', 'safari16.4'],
    minify: !process.env.TAURI_ENV_DEBUG ? 'esbuild' : false,
    sourcemap: Boolean(process.env.TAURI_ENV_DEBUG),
  },
});
