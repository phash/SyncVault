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
    rollupOptions: {
      output: {
        manualChunks: {
          // React runtime — needed on every page, cached separately from app code
          react: ['react', 'react-dom', 'react-dom/client'],
          // Pipeline editor deps — only loaded when user opens PipelineEditorPage
          xyflow: ['@xyflow/react', '@dagrejs/dagre'],
          // i18n — loaded on every page but large; separate chunk keeps main.js small
          i18n: ['i18next', 'react-i18next'],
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
