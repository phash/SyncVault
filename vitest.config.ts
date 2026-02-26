import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'core',
          root: './packages/core',
          include: ['src/**/*.spec.ts'],
        },
      },
      {
        test: {
          name: 'service',
          root: './packages/service',
          include: ['src/**/*.spec.ts'],
        },
      },
      {
        test: {
          name: 'app',
          root: './packages/app',
          environment: 'jsdom',
          setupFiles: ['./src/renderer/test-setup.ts'],
          include: ['src/**/*.spec.ts', 'src/**/*.spec.tsx'],
        },
      },
    ],
  },
});
