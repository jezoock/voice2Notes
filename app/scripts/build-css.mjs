import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sass from 'sass';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const themesDir = path.join(appDir, 'src', 'themes');
const outDir = path.join(appDir, 'dist', 'css');

fs.mkdirSync(outDir, { recursive: true });

for (const theme of ['dark', 'light', 'neumorphism', 'neumorphism-dark']) {
  const input = path.join(themesDir, `${theme}.scss`);
  const result = sass.compile(input, {
    loadPaths: [path.join(appDir, 'node_modules'), themesDir],
    style: 'compressed',
  });
  const target = path.join(outDir, `${theme}.css`);
  fs.writeFileSync(target, result.css, 'utf8');
  console.log(`Compiled theme ${theme} -> ${path.relative(appDir, target)} (${(result.css.length / 1024).toFixed(1)} kB)`);
}
