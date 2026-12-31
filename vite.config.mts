import { defineConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const configDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(configDir, 'src/renderer'),
  base: './',
  build: {
    outDir: path.resolve(configDir, 'dist/renderer'),
    emptyOutDir: true,
    target: 'chrome130',
    sourcemap: true
  },
});
