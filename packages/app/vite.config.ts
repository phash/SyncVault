import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
// Review 2026-11-12 #42: the meta tag is the only CSP a file:// renderer gets.
import { prodCspPlugin } from './src/shared/csp';

export default defineConfig({
  root: __dirname,
  base: './',
  plugins: [tailwindcss(), prodCspPlugin()],
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // vite 8 / rollup 4 dropped the object form of `manualChunks` — this
        // is the function-form equivalent, producing the same react / xyflow /
        // i18n vendor chunks the bundle-size budgets expect.
        manualChunks(id: string) {
          // i18n — loaded on every page but large; separate chunk keeps main.js small
          if (
            id.includes('/node_modules/i18next/') ||
            id.includes('/node_modules/react-i18next/')
          ) {
            return 'i18n';
          }
          // Pipeline editor deps — only loaded when user opens PipelineEditorPage
          if (id.includes('/node_modules/@xyflow/') || id.includes('/node_modules/@dagrejs/')) {
            return 'xyflow';
          }
          // React runtime — needed on every page, cached separately from app code
          if (id.includes('/node_modules/react/') || id.includes('/node_modules/react-dom/')) {
            return 'react';
          }
          return undefined;
        },
      },
    },
  },
  resolve: {
    alias: {
      // Redirect @syncvault/core to the browser-safe types-only module
      '@syncvault/core': path.resolve(__dirname, '../core/src/models/types.ts'),
    },
  },
});
