import eslint from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import reactHooks from 'eslint-plugin-react-hooks';

// eslint's own defineConfig — typescript-eslint deprecated its config helper.
export default defineConfig(
  // Global ignores. vite.config.ts is linted (review 2026-11-12 #106: its
  // deprecated Rolldown options went unnoticed while it was ignored). e2e
  // specs stay ignored: no tsconfig covers them, so the type-checked rules
  // cannot run there.
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', '**/*.js', '**/*.mjs', '**/scripts/**', 'showcase/**', '**/e2e/**', '.remember/**', '.win-build/**', '.win-test/**', '.claude/**', 'website/report-api/**'],
  },

  // Base config for all TS files
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            'vitest.config.ts',
            'packages/*/vitest.config.ts',
            'packages/app/.storybook/*.ts',
            'packages/app/vite.config.ts',
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      // Review 2026-11-12 #144: a deprecated API (z.nativeEnum, a Vite or
      // Electron option) is removed by the next major. Allowed: our own
      // keytar migration, still called on every start until it is removed.
      '@typescript-eslint/no-deprecated': [
        'error',
        {
          allow: [{ from: 'file', name: ['migrateAiKeysToKeytar', '_legacyDecryptApiKey'] }],
        },
      ],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/explicit-function-return-type': 'warn',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      eqeqeq: 'error',
      'no-var': 'error',
      'prefer-const': 'error',
      // eslint 10 added `no-useless-assignment` to recommended. It flags
      // idiomatic defensive initializers (e.g. `let size = 0` followed by a
      // try/catch that either reassigns or returns early) as dead stores —
      // those are intentional and harmless, and removing them can trip TS's
      // definite-assignment analysis. Keep it visible as a warning rather than
      // a hard error.
      'no-useless-assignment': 'warn',
    },
  },

  // React / JSX A11y rules for app package
  {
    files: ['packages/app/**/*.tsx', 'packages/app/**/*.ts'],
    plugins: {
      'jsx-a11y': jsxA11y,
      'react-hooks': reactHooks,
    },
    rules: {
      ...jsxA11y.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,
      // eslint-plugin-react-hooks 7.1 (React-19 compiler-aligned) promoted
      // several advisory rules to error level in `recommended`. The patterns
      // they flag here (setState inside a WebSocket/refetch effect, etc.) are
      // intentional and fully covered by passing tests; bulk-refactoring all
      // of them is higher risk than the rules' value for a stability-critical
      // backup tool. We adopt them as WARNINGS (visible tech-debt) rather than
      // hard errors, and revisit when those effects are next touched.
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/purity': 'warn',
      'react-hooks/immutability': 'warn',
      'jsx-a11y/alt-text': 'error',
      'jsx-a11y/anchor-has-content': 'error',
      'jsx-a11y/aria-props': 'error',
      'jsx-a11y/aria-role': 'error',
      'jsx-a11y/click-events-have-key-events': 'error',
      'jsx-a11y/interactive-supports-focus': 'error',
      'jsx-a11y/label-has-associated-control': 'error',
      'jsx-a11y/no-autofocus': 'warn',
    },
  },

  // Relaxed rules for test files
  {
    files: ['**/*.spec.ts', '**/*.spec.tsx', '**/*.test.ts', '**/*.test.tsx'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/require-await': 'off',
      'no-console': 'off',
    },
  },

  // Review 2026-11-12 #35: no native browser dialogs in the renderer. Every
  // question goes through ConfirmDialog (window.confirm could leave the
  // form's text fields without a caret on Windows Electron). Guarded by
  // packages/app/src/renderer/no-native-dialogs.spec.ts as well.
  {
    files: ['packages/app/src/renderer/**/*.ts', 'packages/app/src/renderer/**/*.tsx'],
    ignores: ['**/*.spec.ts', '**/*.spec.tsx', '**/*.stories.tsx'],
    rules: {
      'no-restricted-globals': [
        'error',
        ...['confirm', 'alert', 'prompt'].map((name) => ({
          name,
          message: 'Use ConfirmDialog, not a native browser dialog (review 2026-11-12 #35).',
        })),
      ],
      'no-restricted-properties': [
        'error',
        ...['window', 'globalThis'].flatMap((object) =>
          ['confirm', 'alert', 'prompt'].map((property) => ({
            object,
            property,
            message: 'Use ConfirmDialog, not a native browser dialog (review 2026-11-12 #35).',
          })),
        ),
      ],
    },
  },

  // CLI files use console.log legitimately
  {
    files: ['**/cli/**/*.ts'],
    rules: {
      'no-console': 'off',
    },
  },

  // Storybook files — types may be unavailable before npm install; not compiled by app tsc
  {
    files: ['packages/app/.storybook/*.ts', 'packages/app/src/**/*.stories.tsx'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
    },
  },
);
