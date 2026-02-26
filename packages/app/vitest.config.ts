import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'app',
    root: '.',
    environment: 'jsdom',
    setupFiles: ['./src/renderer/test-setup.ts'],
    include: ['src/**/*.spec.ts', 'src/**/*.spec.tsx'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: [
        'src/**/*.spec.ts',
        'src/**/*.spec.tsx',
        'src/**/*.test.ts',
        'src/**/*.test.tsx',
        'src/index.ts',
        'src/**/*.d.ts',
        'src/**/types/**',
        'src/**/mocks/**',
      ],
      thresholds: {
        branches: 70,
        functions: 75,
        lines: 70,
        statements: 70,
      },
    },
  },
});
