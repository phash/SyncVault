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
    // Review 2026-11-12 #143: `build.rollupOptions` and `output.manualChunks`
    // are deprecated in Vite 8 / Rolldown (and manualChunks is silently
    // ignored once anything sets codeSplitting). This is the documented
    // equivalent: one group whose name() returns the chunk name, producing the
    // react / xyflow / i18n vendor chunks the bundle-size budgets require.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name(id: string): string | null {
                // i18n — loaded on every page but large; separate chunk keeps main.js small
                if (
                  id.includes('/node_modules/i18next/') ||
                  id.includes('/node_modules/react-i18next/')
                ) {
                  return 'i18n';
                }
                // Pipeline editor deps — only loaded when user opens PipelineEditorPage
                if (
                  id.includes('/node_modules/@xyflow/') ||
                  id.includes('/node_modules/@dagrejs/')
                ) {
                  return 'xyflow';
                }
                // React runtime — needed on every page, cached separately from app code
                if (
                  id.includes('/node_modules/react/') ||
                  id.includes('/node_modules/react-dom/')
                ) {
                  return 'react';
                }
                return null;
              },
            },
          ],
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
