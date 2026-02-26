import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@syncvault/core': path.resolve(__dirname, '../packages/core/src/models/types.ts'),
    },
    extensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs'],
  },
  css: {
    // Vite handles CSS imports natively
  },
});
