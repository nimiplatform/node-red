import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';

const REPO_ROOT = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: REPO_ROOT,
  base: './',
  cacheDir: resolve(REPO_ROOT, '.vite'),
  plugins: [nimiAppVitePlugin({ root: REPO_ROOT })],
  build: {
    outDir: resolve(REPO_ROOT, 'dist/renderer'),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: '127.0.0.1',
    port: 4439,
    strictPort: true,
  },
});
