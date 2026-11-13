# Install notes for audit-v0.1.9-phase-1-2

> **Superseded (review 2026-11-12 #110, 2026-11-13):** a plain `npm install`
> resolves again. Storybook was long since replaced (10.x has no such
> conflict); the flag had stayed only because eslint-plugin-jsx-a11y 6.10.2
> declares ESLint up to ^9 while the repo runs ESLint 10. The root
> `package.json` now settles that with
> `"overrides": { "eslint-plugin-jsx-a11y": { "eslint": "$eslint" } }`, and
> `packages/app/src/main/repo-tooling.spec.ts` checks every root eslint plugin
> against the installed ESLint. The notes below are kept as history.

## `--legacy-peer-deps` required

On this branch, `npm install` must be run with `--legacy-peer-deps`:

```bash
npm install --legacy-peer-deps
```

### Why

Task 1.5 (Electron 40.6.1 → 40.8.5 + 14 CVE fixes) needed `npm audit fix` to
touch Storybook's transitive chain. Storybook 8.6.14 and 8.6.18 have a
peer-dependency conflict between `@storybook/react-vite` and `@storybook/manager-api`
that only surfaces in devDependencies. Since Storybook is exclusively a dev tool
(not shipped in any production bundle), bypassing strict peer resolution with
`--legacy-peer-deps` is safe: no production code path imports Storybook.

### When this goes away

When Storybook is bumped to a version that resolves the internal peer conflict
(future minor or major), `--legacy-peer-deps` can be dropped. Until then, the
Husky pre-commit hooks and CI runners also need the flag.

### Alternative

If a developer prefers not to set the flag globally, add an `.npmrc` in the
repo root containing:

```
legacy-peer-deps=true
```

(Currently not committed to keep the rest of the monorepo's install flow
unchanged. Add if needed.)
