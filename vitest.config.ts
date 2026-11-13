import { defineConfig } from 'vitest/config';

// One source of truth per concern (review 2026-11-12 #107):
//   - each package's own vitest.config.ts defines its project (name,
//     environment, setup, include) — also used by `cd packages/x && npx vitest`;
//   - coverage is configured HERE only: in projects mode vitest reads the
//     coverage block of the root config and ignores the projects' ones, so the
//     thresholds that used to sit in the package configs enforced nothing.
// Measured 2026-11-13 per package (lines/branches/functions): core 95/85/93,
// service 89/81/89, app 89/85/84 — `npm run coverage` fails below these
// floors. ci:local does not run coverage (it costs a full second suite run).
const PACKAGE_FLOORS = { branches: 70, functions: 75, lines: 70, statements: 70 };

export default defineConfig({
  test: {
    projects: [
      'packages/core/vitest.config.ts',
      'packages/service/vitest.config.ts',
      'packages/app/vitest.config.ts',
    ],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.{ts,tsx}'],
      exclude: [
        '**/*.spec.{ts,tsx}',
        '**/*.test.{ts,tsx}',
        '**/*.stories.{ts,tsx}',
        'packages/*/src/index.ts',
        '**/*.d.ts',
        '**/types/**',
        '**/mocks/**',
      ],
      // The aggregate AND each package: in the aggregate alone one package
      // could sink far below the floor while the others held the sum up.
      thresholds: {
        ...PACKAGE_FLOORS,
        'packages/core/src/**': PACKAGE_FLOORS,
        'packages/service/src/**': PACKAGE_FLOORS,
        'packages/app/src/**': PACKAGE_FLOORS,
      },
    },
  },
});
