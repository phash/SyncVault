import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'service',
    root: '.',
    include: ['src/**/*.spec.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.spec.ts',
        'src/**/*.test.ts',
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
