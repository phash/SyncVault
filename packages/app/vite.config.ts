import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

export default defineConfig({
  root: __dirname,
  base: './',
  plugins: [tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
  },
  resolve: {
    alias: {
      // Redirect @syncvault/core to the browser-safe types-only module
      '@syncvault/core': path.resolve(__dirname, '../core/src/models/types.ts'),
    },
  },
});
