# Sicherung Action Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a "Sicherung" (backup) job mode to SyncVault: pick one or more source folders, one destination, optionally pack them into a dated `.7z`, and keep only the N most recent backups.

**Architecture:** A Sicherung compiles to a workflow DAG `source-1..n → backup → retention`, joined by an `on-success` edge so a failed pack never triggers a prune. The `backup` step produces exactly one dated artifact (archive or run folder) and records it in a new `backup_artifacts` ledger table; the `retention` step prunes surplus artifacts using that ledger behind five independent guards. The existing "Zip-Backup" builder mode is replaced by the new mode.

**Tech Stack:** TypeScript 6 (strict, `noUncheckedIndexedAccess`), Node 24+, Zod 4, better-sqlite3, Fastify 5, React 19, Vitest 4, Playwright, electron-builder, bundled 7-Zip standalone console (`7za.exe`).

**Spec:** [`docs/superpowers/specs/2026-09-04-sicherung-action-design.md`](../specs/2026-09-04-sicherung-action-design.md) — read it alongside this plan; the plan argues from it.

## Global Constraints

These apply to **every** task. They are not repeated per task.

- **CI is local-first.** Run `npm run ci:local:fast` in the inner loop, `npm run ci:local` before the final commit of a task. **Never** run `gh workflow enable`, never push to trigger CI, never suggest "let's see what CI says". The GitHub workflows are deliberately disabled.
- **SDD / TDD is mandatory.** Write the spec (test) first, watch it fail, then implement. No production code without a preceding failing test.
- **`@syncvault/core` is a dist-boundary dependency.** After changing anything under `packages/core/src`, run `npm run build --workspace=@syncvault/core` **before** running service or app tests, or those specs keep seeing the old types.
- **TypeScript:** `strict: true`, `noUncheckedIndexedAccess: true`. Array and index access yields `T | undefined` — handle it. No `any`; use `unknown` + Zod. No `as` assertions without a written justification comment.
- **ESM:** every relative import ends in `.js`, even from a `.ts` file.
- **Errors:** custom classes extend `SyncVaultError` (`packages/core/src/models/errors.ts:9`), constructor `(message, code, context?)`. Never swallow an error silently.
- **Paths:** anything client-supplied goes through `resolveSafePath(p, { allowedRoots })` and the _canonical return value_ is what downstream fs calls use. Never re-use the raw input after validation.
- **Commits:** Conventional Commits (commitlint enforced). If `git commit` fails with `fatal: Needed a single revision`, run `git config --local core.safecrlf false` — do **not** use `--no-verify`.
- **i18n:** any new user-facing string needs a key in all five locales: `packages/app/src/renderer/i18n/locales/{de,en,it,fr,es}.json`. German is the default and the source of truth.
- **Naming:** the new core files live under `packages/core/src/workflow/operations/`, **not** under `packages/core/src/backup/` — that directory is the _config_ backup (`config-backup-service.ts`). For the same reason the result type is `BackupArtifactResult`, never `BackupResult`: that name is already exported from `packages/core/src/index.ts:83`.
- **Test DBs** use `:memory:` SQLite.

---

## File Structure

**Create (core):**

| File                                                                   | Responsibility                                                                                 |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `packages/core/src/workflow/operations/backup-name.ts`                 | Pure. Date-token expansion, prefix extraction, template validation, collision counter. No I/O. |
| `packages/core/src/workflow/operations/backup-name.spec.ts`            | Its specs.                                                                                     |
| `packages/core/src/workflow/operations/sevenzip.ts`                    | Locates and drives the 7-Zip binary. The only place that spawns a process.                     |
| `packages/core/src/workflow/operations/sevenzip.spec.ts`               | Its specs.                                                                                     |
| `packages/core/src/workflow/operations/backup.ts`                      | Groups inputs by source root, writes one artifact (archive or folder), tmp+rename.             |
| `packages/core/src/workflow/operations/backup.spec.ts`                 | Its specs.                                                                                     |
| `packages/core/src/workflow/operations/retention.ts`                   | Pure. Decides what to delete. No I/O.                                                          |
| `packages/core/src/workflow/operations/retention.spec.ts`              | Its specs.                                                                                     |
| `packages/core/src/db/repositories/backup-artifact-repository.ts`      | The ledger.                                                                                    |
| `packages/core/src/db/repositories/backup-artifact-repository.spec.ts` | Its specs.                                                                                     |

**Create (app / build):**

| File                                                              | Responsibility                                             |
| ----------------------------------------------------------------- | ---------------------------------------------------------- |
| `packages/app/scripts/fetch-7zip.mjs`                             | Downloads `7za.exe` with a SHA-256 check before packaging. |
| `packages/app/src/renderer/components/BackupHistoryList.tsx`      | "Letzte Sicherungen" list.                                 |
| `packages/app/src/renderer/components/BackupHistoryList.spec.tsx` | Its specs.                                                 |
| `packages/app/e2e/tests/17-backup-action.spec.ts`                 | Real-sync e2e.                                             |

**Modify:**

| File                                                             | Change                                                        |
| ---------------------------------------------------------------- | ------------------------------------------------------------- | ------------- |
| `packages/core/src/db/database.ts`                               | `V9_MIGRATIONS` + the `currentVersion < 9` branch.            |
| `packages/core/src/db/repositories/index.ts`                     | Export the new repository + its types.                        |
| `packages/core/src/index.ts`                                     | Barrel exports for the new public types.                      |
| `packages/core/src/workflow/workflow-types.ts`                   | `WorkflowStepType` += `'backup'                               | 'retention'`. |
| `packages/core/src/models/workflow-schemas.ts`                   | Two new `.strict()` union members.                            |
| `packages/core/src/workflow/operations/pack.ts`                  | Delete the silent `7z → zip` fallback.                        |
| `packages/core/src/workflow/workflow-executor.ts`                | Two `case` branches + optional repository in the constructor. |
| `packages/service/src/server.ts`                                 | `Repositories.backupArtifacts`.                               |
| `packages/service/src/services/sync-engine-service.ts:457`       | Pass the repository to `WorkflowExecutor`.                    |
| `packages/service/src/routes/workflow-routes.ts`                 | `GET /workflows/:id/backups`.                                 |
| `packages/app/src/renderer/pipeline/types.ts`                    | `ActionType` += two entries.                                  |
| `packages/app/src/renderer/pipeline/node-registry.ts`            | Two `NodeDefinition`s.                                        |
| `packages/app/src/renderer/pipeline/compiler.ts`                 | `mapNodeTypeToStepType` + the `case`.                         |
| `packages/app/src/renderer/pages/simple-job-mapping.ts`          | `'zip'` mode → `'backup'` mode.                               |
| `packages/app/src/renderer/pages/SimpleJobBuilderPage.tsx`       | New fields + live preview.                                    |
| `packages/app/src/renderer/i18n/locales/{de,en,it,fr,es}.json`   | New keys.                                                     |
| `packages/app/electron-builder.yml`                              | `extraResources` + `predist` hook.                            |
| `CLAUDE.md`, `docs/patterns.md`, `planung/status-and-backlog.md` | Documentation.                                                |

---

## Task 1: Name templates and the collision counter

Pure functions, zero I/O, so the riskiest downstream logic can be tested without a filesystem.

**Files:**

- Create: `packages/core/src/workflow/operations/backup-name.ts`
- Test: `packages/core/src/workflow/operations/backup-name.spec.ts`

**Interfaces:**

- Consumes: `SyncVaultError` from `../../models/errors.js`.
- Produces:
  - `expandNameTemplate(template: string, at: Date): string`
  - `nameTemplatePrefix(template: string): string`
  - `assertValidNameTemplate(template: string): void` (throws `InvalidNameTemplateError`)
  - `resolveArtifactName(o: ResolveNameOptions): Promise<string>` → absolute path
  - `class InvalidNameTemplateError extends SyncVaultError` (code `INVALID_NAME_TEMPLATE`)
  - `class BackupNameExhaustedError extends SyncVaultError` (code `BACKUP_NAME_EXHAUSTED`)
  - `interface ResolveNameOptions { destDir: string; expandedName: string; extension: string; existsOnDisk: (p: string) => Promise<boolean>; existsInLedger: (p: string) => boolean; }`

- [ ] **Step 1: Write the failing test**

Create `packages/core/src/workflow/operations/backup-name.spec.ts`:

```ts
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import {
  expandNameTemplate,
  nameTemplatePrefix,
  assertValidNameTemplate,
  resolveArtifactName,
  InvalidNameTemplateError,
  BackupNameExhaustedError,
} from './backup-name.js';

// 2026-09-05T03:00:07 local time — the scenario from the spec.
const AT = new Date(2026, 8, 5, 3, 0, 7);

describe('expandNameTemplate', () => {
  it('expands the full date template from the spec', () => {
    expect(expandNameTemplate('meinesicherung_%YYYY%MM%DD', AT)).toBe('meinesicherung_20260905');
  });

  it('zero-pads every numeric token', () => {
    expect(expandNameTemplate('%YYYY-%MM-%DD_%HH-%mm-%ss', AT)).toBe('2026-09-05_03-00-07');
  });

  it('uses the last two digits for %YY', () => {
    expect(expandNameTemplate('%YY', AT)).toBe('26');
  });

  it('distinguishes %MM (month) from %mm (minute)', () => {
    expect(expandNameTemplate('%MM|%mm', AT)).toBe('09|00');
  });

  it('leaves a template without tokens untouched', () => {
    expect(expandNameTemplate('backup', AT)).toBe('backup');
  });

  it('leaves an unknown percent sequence as a literal', () => {
    expect(expandNameTemplate('100%done_%DD', AT)).toBe('100%done_05');
  });

  it('is not stateful across calls', () => {
    expect(expandNameTemplate('%DD', AT)).toBe('05');
    expect(expandNameTemplate('%DD', AT)).toBe('05');
  });
});

describe('nameTemplatePrefix', () => {
  it('returns the literal part before the first token', () => {
    expect(nameTemplatePrefix('meinesicherung_%YYYY%MM%DD')).toBe('meinesicherung_');
  });

  it('returns the whole template when it contains no token', () => {
    expect(nameTemplatePrefix('backup')).toBe('backup');
  });

  it('returns an empty string when the template starts with a token', () => {
    expect(nameTemplatePrefix('%YYYY_backup')).toBe('');
  });
});

describe('assertValidNameTemplate', () => {
  it('accepts the template from the spec', () => {
    expect(() => assertValidNameTemplate('meinesicherung_%YYYY%MM%DD')).not.toThrow();
  });

  it.each(['<', '>', ':', '"', '/', '\\', '|', '?', '*'])(
    'rejects the forbidden character %s',
    (ch) => {
      expect(() => assertValidNameTemplate(`backup${ch}x`)).toThrow(InvalidNameTemplateError);
    },
  );

  it('rejects a control character', () => {
    expect(() => assertValidNameTemplate('backup\u0001')).toThrow(InvalidNameTemplateError);
  });

  it('rejects an empty or blank template', () => {
    expect(() => assertValidNameTemplate('')).toThrow(InvalidNameTemplateError);
    expect(() => assertValidNameTemplate('   ')).toThrow(InvalidNameTemplateError);
  });

  it('rejects leading or trailing whitespace', () => {
    expect(() => assertValidNameTemplate(' backup')).toThrow(InvalidNameTemplateError);
    expect(() => assertValidNameTemplate('backup ')).toThrow(InvalidNameTemplateError);
  });

  it('rejects a trailing dot', () => {
    expect(() => assertValidNameTemplate('backup.')).toThrow(InvalidNameTemplateError);
  });

  it.each(['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT9'])(
    'rejects the reserved device name %s',
    (name) => {
      expect(() => assertValidNameTemplate(name)).toThrow(InvalidNameTemplateError);
    },
  );

  it('accepts a reserved name that is only a prefix of the template', () => {
    expect(() => assertValidNameTemplate('CON%DD')).not.toThrow();
  });

  it('does not treat a path traversal attempt as merely invalid characters', () => {
    expect(() => assertValidNameTemplate('..\\..\\evil')).toThrow(InvalidNameTemplateError);
  });
});

describe('resolveArtifactName', () => {
  const base = {
    destDir: path.join('d:', 'sicherung'),
    expandedName: 'meinesicherung_20260905',
    extension: '.7z',
  };

  it('returns the plain name when nothing is taken', async () => {
    const got = await resolveArtifactName({
      ...base,
      existsOnDisk: () => Promise.resolve(false),
      existsInLedger: () => false,
    });
    expect(got).toBe(path.join(base.destDir, 'meinesicherung_20260905.7z'));
  });

  it('appends _2 when the name exists on disk', async () => {
    const taken = path.join(base.destDir, 'meinesicherung_20260905.7z');
    const got = await resolveArtifactName({
      ...base,
      existsOnDisk: (p) => Promise.resolve(p === taken),
      existsInLedger: () => false,
    });
    expect(got).toBe(path.join(base.destDir, 'meinesicherung_20260905_2.7z'));
  });

  it('appends _2 when the name exists only in the ledger', async () => {
    const taken = path.join(base.destDir, 'meinesicherung_20260905.7z');
    const got = await resolveArtifactName({
      ...base,
      existsOnDisk: () => Promise.resolve(false),
      existsInLedger: (p) => p === taken,
    });
    expect(got).toBe(path.join(base.destDir, 'meinesicherung_20260905_2.7z'));
  });

  it('does not recycle a gap left by a manually deleted archive', async () => {
    // _2 is gone from disk but its ledger row survives — it must stay reserved.
    const ledger = new Set([
      path.join(base.destDir, 'meinesicherung_20260905.7z'),
      path.join(base.destDir, 'meinesicherung_20260905_2.7z'),
    ]);
    const got = await resolveArtifactName({
      ...base,
      existsOnDisk: (p) =>
        Promise.resolve(p === path.join(base.destDir, 'meinesicherung_20260905.7z')),
      existsInLedger: (p) => ledger.has(p),
    });
    expect(got).toBe(path.join(base.destDir, 'meinesicherung_20260905_3.7z'));
  });

  it('supports a directory artifact (empty extension)', async () => {
    const got = await resolveArtifactName({
      ...base,
      extension: '',
      existsOnDisk: () => Promise.resolve(false),
      existsInLedger: () => false,
    });
    expect(got).toBe(path.join(base.destDir, 'meinesicherung_20260905'));
  });

  it('gives up after 999 suffixes instead of searching forever', async () => {
    await expect(
      resolveArtifactName({
        ...base,
        existsOnDisk: () => Promise.resolve(true),
        existsInLedger: () => false,
      }),
    ).rejects.toBeInstanceOf(BackupNameExhaustedError);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/workflow/operations/backup-name.spec.ts`
Expected: FAIL — `Failed to resolve import "./backup-name.js"`.

- [ ] **Step 3: Write minimal implementation**

Create `packages/core/src/workflow/operations/backup-name.ts`:

```ts
// ---------------------------------------------------------------------------
// SyncVault — Backup Name Templates
// ---------------------------------------------------------------------------
// Pure, no I/O. Expands the date tokens a Sicherung job uses for its artifact
// name (`meinesicherung_%YYYY%MM%DD`), validates the template, and resolves
// collisions with a `_2`, `_3`, … counter.
//
// Nothing here silently repairs a bad template: a forbidden character is
// rejected, never substituted. A user who is shown one name and gets another
// cannot trust the tool.
// ---------------------------------------------------------------------------

import path from 'node:path';
import { SyncVaultError } from '../../models/errors.js';

/** Supported date tokens, longest-first so `%YYYY` wins over `%YY`. */
export const NAME_TOKENS = ['%YYYY', '%YY', '%MM', '%DD', '%HH', '%mm', '%ss'] as const;

const TOKEN_GLOBAL = /%(?:YYYY|YY|MM|DD|HH|mm|ss)/g;
const TOKEN_FIRST = /%(?:YYYY|YY|MM|DD|HH|mm|ss)/;

// Characters Windows forbids in a filename, plus C0 control characters.
const FORBIDDEN_CHARS = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

const MAX_SUFFIX = 999;

/** Thrown when a name template could not produce a safe filename. */
export class InvalidNameTemplateError extends SyncVaultError {
  constructor(template: string, reason: string) {
    super(`Invalid backup name template "${template}": ${reason}`, 'INVALID_NAME_TEMPLATE', {
      template,
      reason,
    });
    this.name = 'InvalidNameTemplateError';
  }
}

/** Thrown when 999 suffixes were all taken. */
export class BackupNameExhaustedError extends SyncVaultError {
  constructor(expandedName: string) {
    super(
      `No free backup name after ${MAX_SUFFIX} attempts for "${expandedName}"`,
      'BACKUP_NAME_EXHAUSTED',
      { expandedName },
    );
    this.name = 'BackupNameExhaustedError';
  }
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/** Expand the date tokens. Everything else stays literal. */
export function expandNameTemplate(template: string, at: Date): string {
  return template.replace(TOKEN_GLOBAL, (token) => {
    switch (token) {
      case '%YYYY':
        return pad(at.getFullYear(), 4);
      case '%YY':
        return pad(at.getFullYear() % 100);
      case '%MM':
        return pad(at.getMonth() + 1);
      case '%DD':
        return pad(at.getDate());
      case '%HH':
        return pad(at.getHours());
      case '%mm':
        return pad(at.getMinutes());
      case '%ss':
        return pad(at.getSeconds());
      default:
        return token;
    }
  });
}

/**
 * The literal part before the first token. This is what the retention guard
 * matches artifact basenames against, so it must never contain a token.
 */
export function nameTemplatePrefix(template: string): string {
  const match = TOKEN_FIRST.exec(template);
  return match ? template.slice(0, match.index) : template;
}

/** Throw unless `template` can only ever expand to a safe filename. */
export function assertValidNameTemplate(template: string): void {
  if (template.trim() === '') {
    throw new InvalidNameTemplateError(template, 'template is empty');
  }
  if (template !== template.trim()) {
    throw new InvalidNameTemplateError(template, 'leading or trailing whitespace');
  }
  if (template.endsWith('.')) {
    throw new InvalidNameTemplateError(template, 'trailing dot');
  }
  // Tokens themselves expand to digits only, so checking the literal remainder
  // is enough to know the expanded name is clean.
  const literal = template.replace(TOKEN_GLOBAL, '');
  if (FORBIDDEN_CHARS.test(literal)) {
    throw new InvalidNameTemplateError(template, 'contains a character forbidden in filenames');
  }
  // Anchored: `CON` is reserved, `CON%DD` expands to `CON05` and is fine.
  if (RESERVED_DEVICE.test(template)) {
    throw new InvalidNameTemplateError(template, 'reserved Windows device name');
  }
}

export interface ResolveNameOptions {
  /** Directory the artifact is written into. */
  destDir: string;
  /** Already-expanded base name, without extension. */
  expandedName: string;
  /** `.7z` / `.zip` / `.tar.gz`, or `''` for a run folder. */
  extension: string;
  existsOnDisk: (absolutePath: string) => Promise<boolean>;
  existsInLedger: (absolutePath: string) => boolean;
}

/**
 * First free absolute path: `<name><ext>`, then `<name>_2<ext>`, …
 *
 * Both disk AND ledger are consulted. If an archive is deleted outside
 * SyncVault its number must stay reserved while the ledger row lives, or two
 * rows end up pointing at one path and the retention counter miscounts.
 */
export async function resolveArtifactName(o: ResolveNameOptions): Promise<string> {
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const name = n === 1 ? o.expandedName : `${o.expandedName}_${n}`;
    const full = path.join(o.destDir, `${name}${o.extension}`);
    if (!o.existsInLedger(full) && !(await o.existsOnDisk(full))) {
      return full;
    }
  }
  throw new BackupNameExhaustedError(o.expandedName);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/workflow/operations/backup-name.spec.ts`
Expected: PASS, all cases green.

- [ ] **Step 5: Export from the barrel and typecheck**

Add to `packages/core/src/index.ts`, next to the other workflow exports:

```ts
export {
  expandNameTemplate,
  nameTemplatePrefix,
  assertValidNameTemplate,
  resolveArtifactName,
  InvalidNameTemplateError,
  BackupNameExhaustedError,
  NAME_TOKENS,
} from './workflow/operations/backup-name.js';
export type { ResolveNameOptions } from './workflow/operations/backup-name.js';
```

Run: `npm run typecheck` — Expected: clean.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/workflow/operations/backup-name.ts \
        packages/core/src/workflow/operations/backup-name.spec.ts \
        packages/core/src/index.ts
git commit -m "feat(backup): add backup name templates and collision counter"
```

---

## Task 2: The `backup_artifacts` ledger

**Files:**

- Modify: `packages/core/src/db/database.ts` (add `V9_MIGRATIONS` after `V8_MIGRATIONS` at line 145, and the version branch after the `currentVersion < 8` block at line 230)
- Create: `packages/core/src/db/repositories/backup-artifact-repository.ts`
- Test: `packages/core/src/db/repositories/backup-artifact-repository.spec.ts`
- Modify: `packages/core/src/db/repositories/index.ts`

**Interfaces:**

- Consumes: nothing from earlier tasks.
- Produces:
  - `interface BackupArtifact { id: string; workflowId: string; runId: string; path: string; kind: 'archive' | 'directory'; namePrefix: string; destDir: string; size: number; createdAt: number; }`
  - `class BackupArtifactRepository` with `insert(a: BackupArtifact): void`, `listByWorkflow(workflowId: string, limit?: number, offset?: number): BackupArtifact[]`, `findByPath(p: string): BackupArtifact | null`, `deleteById(id: string): void`, `deleteByWorkflowId(workflowId: string): number`

- [ ] **Step 1: Write the failing test**

Create `packages/core/src/db/repositories/backup-artifact-repository.spec.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabase } from '../database.js';
import { BackupArtifactRepository, type BackupArtifact } from './backup-artifact-repository.js';

function artifact(over: Partial<BackupArtifact> = {}): BackupArtifact {
  return {
    id: 'a1',
    workflowId: 'wf1',
    runId: 'wf-run-1',
    path: 'd:\\sicherung\\meinesicherung_20260905.7z',
    kind: 'archive',
    namePrefix: 'meinesicherung_',
    destDir: 'd:\\sicherung',
    size: 1024,
    createdAt: 1000,
    ...over,
  };
}

describe('BackupArtifactRepository', () => {
  let db: Database.Database;
  let repo: BackupArtifactRepository;

  beforeEach(() => {
    db = createDatabase(':memory:');
    repo = new BackupArtifactRepository(db);
  });

  it('creates the table at schema version 9', () => {
    const row = db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as {
      ver: number;
    };
    expect(row.ver).toBeGreaterThanOrEqual(9);
  });

  it('round-trips an artifact', () => {
    repo.insert(artifact());
    expect(repo.listByWorkflow('wf1')).toEqual([artifact()]);
  });

  it('lists newest first', () => {
    repo.insert(artifact({ id: 'old', path: 'p-old', createdAt: 100 }));
    repo.insert(artifact({ id: 'new', path: 'p-new', createdAt: 900 }));
    expect(repo.listByWorkflow('wf1').map((a) => a.id)).toEqual(['new', 'old']);
  });

  it('scopes the listing to one workflow', () => {
    repo.insert(artifact({ id: 'mine', path: 'p1' }));
    repo.insert(artifact({ id: 'theirs', path: 'p2', workflowId: 'wf2' }));
    expect(repo.listByWorkflow('wf1').map((a) => a.id)).toEqual(['mine']);
  });

  it('honours limit and offset', () => {
    repo.insert(artifact({ id: 'a', path: 'pa', createdAt: 300 }));
    repo.insert(artifact({ id: 'b', path: 'pb', createdAt: 200 }));
    repo.insert(artifact({ id: 'c', path: 'pc', createdAt: 100 }));
    expect(repo.listByWorkflow('wf1', 2, 1).map((a) => a.id)).toEqual(['b', 'c']);
  });

  it('finds by path', () => {
    repo.insert(artifact());
    expect(repo.findByPath(artifact().path)?.id).toBe('a1');
    expect(repo.findByPath('nope')).toBeNull();
  });

  it('rejects two rows for the same path', () => {
    repo.insert(artifact({ id: 'first' }));
    expect(() => repo.insert(artifact({ id: 'second' }))).toThrow();
  });

  it('rejects an unknown kind', () => {
    // The CHECK constraint is the last line of defence if a caller bypasses Zod.
    expect(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- deliberately invalid input
      repo.insert(artifact({ kind: 'sideways' as any })),
    ).toThrow();
  });

  it('deletes by id', () => {
    repo.insert(artifact());
    repo.deleteById('a1');
    expect(repo.listByWorkflow('wf1')).toEqual([]);
  });

  it('deletes every row of one workflow and reports the count', () => {
    repo.insert(artifact({ id: 'a', path: 'pa' }));
    repo.insert(artifact({ id: 'b', path: 'pb' }));
    repo.insert(artifact({ id: 'c', path: 'pc', workflowId: 'wf2' }));
    expect(repo.deleteByWorkflowId('wf1')).toBe(2);
    expect(repo.listByWorkflow('wf2')).toHaveLength(1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/db/repositories/backup-artifact-repository.spec.ts`
Expected: FAIL — cannot resolve `./backup-artifact-repository.js`.

- [ ] **Step 3: Add the migration**

In `packages/core/src/db/database.ts`, directly after the `V8_MIGRATIONS` array:

```ts
const V9_MIGRATIONS: string[] = [
  // Sicherung (v0.9): the ledger of backup artifacts a workflow produced.
  // Retention deletes ONLY what is recorded here — never a filename glob —
  // so a stranger's file in the destination folder is structurally safe.
  //
  // `dest_dir` is stored per row rather than read from the step config at
  // prune time: if the user later re-points the job, old artifacts must not
  // fall under the new destination's guard.
  //
  // Deliberately NO foreign key to `workflows`: deleting a job must not
  // cascade away the record of backups that still sit on disk. Orphan rows
  // are harmless; lost backups are not.
  `CREATE TABLE IF NOT EXISTS backup_artifacts (
    id           TEXT PRIMARY KEY,
    workflow_id  TEXT NOT NULL,
    run_id       TEXT NOT NULL,
    path         TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK(kind IN ('archive','directory')),
    name_prefix  TEXT NOT NULL,
    dest_dir     TEXT NOT NULL,
    size         INTEGER NOT NULL,
    created_at   INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_backup_artifacts_wf_created
     ON backup_artifacts(workflow_id, created_at DESC)`,
  // Two rows for one path would make the retention counter miscount.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_backup_artifacts_path
     ON backup_artifacts(path)`,
];
```

And inside `runMigrations`, after the `currentVersion < 8` block:

```ts
// Version 9: add backup_artifacts ledger for Sicherung retention
if (currentVersion < 9) {
  for (const sql of V9_MIGRATIONS) {
    db.exec(sql);
  }
  db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(9);
}
```

- [ ] **Step 4: Write the repository**

Create `packages/core/src/db/repositories/backup-artifact-repository.ts`:

```ts
// ---------------------------------------------------------------------------
// SyncVault — BackupArtifactRepository
// ---------------------------------------------------------------------------
// The ledger of artifacts a Sicherung job produced. It is the ONLY authority
// the retention step consults before deleting anything — see
// `workflow/operations/retention.ts` for the five guards built on top of it.
// ---------------------------------------------------------------------------

import type Database from 'better-sqlite3';

export interface BackupArtifact {
  id: string;
  workflowId: string;
  runId: string;
  /** Absolute path of the archive file or the run folder. */
  path: string;
  kind: 'archive' | 'directory';
  /** Literal part of the name template — the retention prefix guard. */
  namePrefix: string;
  /** Destination folder as configured at creation time. */
  destDir: string;
  size: number;
  createdAt: number;
}

interface BackupArtifactRow {
  id: string;
  workflow_id: string;
  run_id: string;
  path: string;
  kind: string;
  name_prefix: string;
  dest_dir: string;
  size: number;
  created_at: number;
}

function rowToArtifact(row: BackupArtifactRow): BackupArtifact {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    runId: row.run_id,
    path: row.path,
    // The CHECK constraint restricts the column to these two values, so the
    // narrowing is sound for any row the schema accepted.
    kind: row.kind === 'directory' ? 'directory' : 'archive',
    namePrefix: row.name_prefix,
    destDir: row.dest_dir,
    size: row.size,
    createdAt: row.created_at,
  };
}

export class BackupArtifactRepository {
  constructor(private readonly db: Database.Database) {}

  insert(a: BackupArtifact): void {
    this.db
      .prepare(
        `INSERT INTO backup_artifacts
           (id, workflow_id, run_id, path, kind, name_prefix, dest_dir, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        a.id,
        a.workflowId,
        a.runId,
        a.path,
        a.kind,
        a.namePrefix,
        a.destDir,
        a.size,
        a.createdAt,
      );
  }

  /** Newest first — the order the retention planner expects. */
  listByWorkflow(workflowId: string, limit?: number, offset = 0): BackupArtifact[] {
    const sql =
      `SELECT * FROM backup_artifacts WHERE workflow_id = ? ORDER BY created_at DESC, id ASC` +
      (limit === undefined ? '' : ' LIMIT ? OFFSET ?');
    const rows = (
      limit === undefined
        ? this.db.prepare(sql).all(workflowId)
        : this.db.prepare(sql).all(workflowId, limit, offset)
    ) as BackupArtifactRow[];
    return rows.map(rowToArtifact);
  }

  findByPath(p: string): BackupArtifact | null {
    const row = this.db.prepare('SELECT * FROM backup_artifacts WHERE path = ?').get(p) as
      | BackupArtifactRow
      | undefined;
    return row ? rowToArtifact(row) : null;
  }

  deleteById(id: string): void {
    this.db.prepare('DELETE FROM backup_artifacts WHERE id = ?').run(id);
  }

  /** Not called by the job-delete path on purpose — see the V9 migration note. */
  deleteByWorkflowId(workflowId: string): number {
    return this.db.prepare('DELETE FROM backup_artifacts WHERE workflow_id = ?').run(workflowId)
      .changes;
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run packages/core/src/db/repositories/backup-artifact-repository.spec.ts packages/core/src/db/database.spec.ts`
Expected: PASS. The existing `database.spec.ts` must stay green — the migration is additive.

- [ ] **Step 6: Export from both barrels**

`packages/core/src/db/repositories/index.ts`:

```ts
export { BackupArtifactRepository } from './backup-artifact-repository.js';
export type { BackupArtifact } from './backup-artifact-repository.js';
```

`packages/core/src/index.ts` — add alongside the other repository exports:

```ts
export { BackupArtifactRepository } from './db/repositories/index.js';
export type { BackupArtifact } from './db/repositories/index.js';
```

Run: `npm run typecheck` — Expected: clean.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/db/database.ts \
        packages/core/src/db/repositories/backup-artifact-repository.ts \
        packages/core/src/db/repositories/backup-artifact-repository.spec.ts \
        packages/core/src/db/repositories/index.ts \
        packages/core/src/index.ts
git commit -m "feat(db): add backup_artifacts ledger (schema v9)"
```

---

## Task 3: The retention planner

The riskiest logic in the whole feature, deliberately built before anything can call it. Pure — decides, never touches the disk.

**Files:**

- Create: `packages/core/src/workflow/operations/retention.ts`
- Test: `packages/core/src/workflow/operations/retention.spec.ts`

**Interfaces:**

- Consumes: `BackupArtifact` from Task 2.
- Produces:
  - `type RetentionAction = 'delete' | 'keep' | 'skip-missing' | 'skip-guard'`
  - `interface RetentionDecision { artifact: BackupArtifact; action: RetentionAction; reason?: string; }`
  - `interface RetentionGuards { isInsideDestDir: (artifactPath: string, destDir: string) => boolean; existsOnDisk: (artifactPath: string, kind: BackupArtifact['kind']) => boolean; }`
  - `planRetention(rows: BackupArtifact[], keepCount: number, guards: RetentionGuards): RetentionDecision[]`

- [ ] **Step 1: Write the failing test**

Create `packages/core/src/workflow/operations/retention.spec.ts`:

```ts
import { describe, it, expect } from 'vitest';
import type { BackupArtifact } from '../../db/repositories/backup-artifact-repository.js';
import { planRetention, type RetentionGuards } from './retention.js';

function artifact(
  id: string,
  createdAt: number,
  over: Partial<BackupArtifact> = {},
): BackupArtifact {
  return {
    id,
    workflowId: 'wf1',
    runId: `run-${id}`,
    path: `d:\\sicherung\\meinesicherung_${id}.7z`,
    kind: 'archive',
    namePrefix: 'meinesicherung_',
    destDir: 'd:\\sicherung',
    size: 10,
    createdAt,
    ...over,
  };
}

/** All guards pass — the baseline every test starts from. */
const allowAll: RetentionGuards = {
  isInsideDestDir: () => true,
  existsOnDisk: () => true,
};

/** Four backups, newest first, matching the spec's `keepCount: 3` scenario. */
const four = [artifact('d', 400), artifact('c', 300), artifact('b', 200), artifact('a', 100)];

function actionsOf(decisions: ReturnType<typeof planRetention>): Record<string, string> {
  return Object.fromEntries(decisions.map((d) => [d.artifact.id, d.action]));
}

describe('planRetention', () => {
  it('keeps the newest N and deletes the rest', () => {
    expect(actionsOf(planRetention(four, 3, allowAll))).toEqual({
      d: 'keep',
      c: 'keep',
      b: 'keep',
      a: 'delete',
    });
  });

  it('keeps everything when keepCount is 0 (unlimited)', () => {
    const actions = Object.values(actionsOf(planRetention(four, 0, allowAll)));
    expect(actions).toEqual(['keep', 'keep', 'keep', 'keep']);
  });

  it('deletes nothing when there are fewer artifacts than keepCount', () => {
    const actions = Object.values(actionsOf(planRetention(four.slice(0, 2), 3, allowAll)));
    expect(actions).toEqual(['keep', 'keep']);
  });

  it('sorts by createdAt itself instead of trusting the input order', () => {
    const shuffled = [four[3]!, four[0]!, four[2]!, four[1]!];
    expect(actionsOf(planRetention(shuffled, 3, allowAll)).a).toBe('delete');
  });

  // ── Guard 2: inside the recorded destination directory ───────────────────
  it('refuses to delete an artifact outside its recorded destDir', () => {
    const escaped = artifact('a', 100, { path: 'c:\\windows\\system32\\meinesicherung_a.7z' });
    const guards: RetentionGuards = {
      ...allowAll,
      isInsideDestDir: (p) => p.startsWith('d:\\sicherung'),
    };
    const decision = planRetention([...four.slice(0, 3), escaped], 3, guards).find(
      (d) => d.artifact.id === 'a',
    );
    expect(decision?.action).toBe('skip-guard');
    expect(decision?.reason).toContain('destDir');
  });

  // ── Guard 3: basename starts with the recorded prefix ────────────────────
  it('refuses to delete an artifact whose name does not match the prefix', () => {
    const foreign = artifact('a', 100, { path: 'd:\\sicherung\\urlaubsfotos.7z' });
    const decision = planRetention([...four.slice(0, 3), foreign], 3, allowAll).find(
      (d) => d.artifact.id === 'a',
    );
    expect(decision?.action).toBe('skip-guard');
    expect(decision?.reason).toContain('prefix');
  });

  it('accepts a name that starts with the prefix but continues differently', () => {
    const ours = artifact('a', 100, { path: 'd:\\sicherung\\meinesicherung_manuell.7z' });
    const decision = planRetention([...four.slice(0, 3), ours], 3, allowAll).find(
      (d) => d.artifact.id === 'a',
    );
    expect(decision?.action).toBe('delete');
  });

  // ── Guard 5: still present, and of the recorded kind ─────────────────────
  it('reports a vanished artifact as skip-missing so only the row is dropped', () => {
    const guards: RetentionGuards = { ...allowAll, existsOnDisk: () => false };
    const decision = planRetention(four, 3, guards).find((d) => d.artifact.id === 'a');
    expect(decision?.action).toBe('skip-missing');
  });

  it('refuses to delete when the on-disk kind does not match the record', () => {
    // Recorded as an archive, but a directory sits there now.
    const guards: RetentionGuards = {
      ...allowAll,
      existsOnDisk: (_p, kind) => kind === 'directory',
    };
    const decision = planRetention(four, 3, guards).find((d) => d.artifact.id === 'a');
    expect(decision?.action).toBe('skip-missing');
  });

  it('never reports delete for an empty ledger', () => {
    expect(planRetention([], 3, allowAll)).toEqual([]);
  });

  it('treats a negative keepCount as unlimited rather than deleting everything', () => {
    const actions = Object.values(actionsOf(planRetention(four, -1, allowAll)));
    expect(actions).toEqual(['keep', 'keep', 'keep', 'keep']);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/workflow/operations/retention.spec.ts`
Expected: FAIL — cannot resolve `./retention.js`.

- [ ] **Step 3: Write the implementation**

Create `packages/core/src/workflow/operations/retention.ts`:

```ts
// ---------------------------------------------------------------------------
// SyncVault — Backup Retention Planner
// ---------------------------------------------------------------------------
// Decides which recorded backup artifacts a Sicherung job may delete. Pure:
// it takes ledger rows plus two injected predicates and returns decisions.
// The caller performs the deletions.
//
// This split exists because the delete path is the most dangerous code in the
// feature. Keeping the decision logic free of I/O means every guard can be
// tested exhaustively without a filesystem, and a bug here surfaces as a
// wrong DECISION in a unit test rather than as a missing backup on a user's
// disk.
//
// Guard 1 of the spec (a ledger row must exist) is structural: `rows` comes
// from `BackupArtifactRepository.listByWorkflow`, so a path with no row is
// never even considered.
// ---------------------------------------------------------------------------

import path from 'node:path';
import type { BackupArtifact } from '../../db/repositories/backup-artifact-repository.js';

export type RetentionAction = 'delete' | 'keep' | 'skip-missing' | 'skip-guard';

export interface RetentionDecision {
  artifact: BackupArtifact;
  action: RetentionAction;
  /** Why a guard rejected the deletion. Goes into the job log verbatim. */
  reason?: string;
}

export interface RetentionGuards {
  /** Guard 2: the canonical artifact path must sit inside its recorded destDir. */
  isInsideDestDir: (artifactPath: string, destDir: string) => boolean;
  /** Guard 5: the path must still exist AND be of the recorded kind. */
  existsOnDisk: (artifactPath: string, kind: BackupArtifact['kind']) => boolean;
}

/**
 * @param rows      Ledger rows for ONE workflow. Re-sorted defensively.
 * @param keepCount How many of the newest to keep. 0 (or negative) = unlimited.
 */
export function planRetention(
  rows: BackupArtifact[],
  keepCount: number,
  guards: RetentionGuards,
): RetentionDecision[] {
  // Do not trust the caller's ordering — a wrong order here deletes the wrong
  // backup, and the repository's ORDER BY is one refactor away from changing.
  const sorted = [...rows].sort((a, b) => b.createdAt - a.createdAt);

  if (keepCount <= 0) {
    return sorted.map((artifact) => ({ artifact, action: 'keep' as const }));
  }

  return sorted.map((artifact, index) => {
    if (index < keepCount) {
      return { artifact, action: 'keep' as const };
    }
    if (!guards.isInsideDestDir(artifact.path, artifact.destDir)) {
      return {
        artifact,
        action: 'skip-guard' as const,
        reason: `path is outside its recorded destDir (${artifact.destDir})`,
      };
    }
    if (!path.basename(artifact.path).startsWith(artifact.namePrefix)) {
      return {
        artifact,
        action: 'skip-guard' as const,
        reason: `name does not start with the recorded prefix "${artifact.namePrefix}"`,
      };
    }
    if (!guards.existsOnDisk(artifact.path, artifact.kind)) {
      return { artifact, action: 'skip-missing' as const };
    }
    return { artifact, action: 'delete' as const };
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/workflow/operations/retention.spec.ts`
Expected: PASS — 12 cases.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/workflow/operations/retention.ts \
        packages/core/src/workflow/operations/retention.spec.ts
git commit -m "feat(backup): add retention planner with five independent guards"
```

---

## Task 4: Real 7-Zip, and no more silent fallback

**Files:**

- Create: `packages/core/src/workflow/operations/sevenzip.ts`
- Test: `packages/core/src/workflow/operations/sevenzip.spec.ts`
- Modify: `packages/core/src/workflow/operations/pack.ts:68` (delete the `7z → zip` fallback)
- Modify: `packages/core/src/workflow/operations/pack.spec.ts` (the existing test that asserts the fallback)

**Interfaces:**

- Consumes: `SyncVaultError`.
- Produces:
  - `interface ArchiveEntry { absolutePath: string; entryName: string; }`
  - `interface SevenZipGroup { cwd: string; relativePaths: string[]; }`
  - `findSevenZip(env?: NodeJS.ProcessEnv): string | null`
  - `appendGroupToArchive(binary: string, archivePath: string, group: SevenZipGroup): Promise<void>`
  - `class SevenZipNotFoundError extends SyncVaultError` (code `SEVENZIP_NOT_FOUND`)

- [ ] **Step 1: Write the failing test**

Create `packages/core/src/workflow/operations/sevenzip.spec.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findSevenZip, appendGroupToArchive, SevenZipNotFoundError } from './sevenzip.js';

let tmp: string;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-7z-'));
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('findSevenZip', () => {
  it('prefers the bundled resource when it exists', () => {
    const bundled = path.join(tmp, process.platform === 'win32' ? '7za.exe' : '7za');
    fs.writeFileSync(bundled, '');
    vi.stubGlobal('process', { ...process, resourcesPath: tmp });
    expect(findSevenZip({})).toBe(bundled);
  });

  it('honours the SYNCVAULT_SEVENZIP_PATH override', () => {
    const custom = path.join(tmp, 'my7z');
    fs.writeFileSync(custom, '');
    expect(findSevenZip({ SYNCVAULT_SEVENZIP_PATH: custom })).toBe(custom);
  });

  it('ignores an override that points at nothing', () => {
    const found = findSevenZip({ SYNCVAULT_SEVENZIP_PATH: path.join(tmp, 'absent') });
    // Falls through to PATH — either a real binary or null, never the bad path.
    expect(found).not.toContain('absent');
  });
});

describe('appendGroupToArchive', () => {
  it('throws SevenZipNotFoundError when the binary is missing', async () => {
    await expect(
      appendGroupToArchive('', path.join(tmp, 'a.7z'), { cwd: tmp, relativePaths: ['x.txt'] }),
    ).rejects.toBeInstanceOf(SevenZipNotFoundError);
  });

  it('creates an archive whose entry names come from the group cwd', async () => {
    // No argument: the real env, so PATH is searched. `findSevenZip({})`
    // would hand it an empty PATH and silently skip this test everywhere.
    const binary = findSevenZip();
    if (!binary) return; // No 7-Zip on this host — covered by the e2e run instead.

    await fsp.mkdir(path.join(tmp, 'src', 'a', 'sub'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'src', 'a', 'sub', 'f.txt'), 'hello');

    const archive = path.join(tmp, 'out.7z');
    await appendGroupToArchive(binary, archive, {
      cwd: path.join(tmp, 'src'),
      relativePaths: [path.join('a', 'sub', 'f.txt')],
    });

    expect(fs.existsSync(archive)).toBe(true);
    // Listing must show the path relative to cwd, not the absolute path.
    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', archive], { encoding: 'utf8' });
    expect(listing).toContain(path.join('a', 'sub', 'f.txt'));
    expect(listing).not.toContain(tmp);
  });

  it('appends a second group to the same archive', async () => {
    const binary = findSevenZip();
    if (!binary) return;

    await fsp.mkdir(path.join(tmp, 'src', 'a'), { recursive: true });
    await fsp.mkdir(path.join(tmp, 'src', 'b'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'src', 'a', 'one.txt'), '1');
    await fsp.writeFile(path.join(tmp, 'src', 'b', 'two.txt'), '2');

    const archive = path.join(tmp, 'out.7z');
    const cwd = path.join(tmp, 'src');
    await appendGroupToArchive(binary, archive, {
      cwd,
      relativePaths: [path.join('a', 'one.txt')],
    });
    await appendGroupToArchive(binary, archive, {
      cwd,
      relativePaths: [path.join('b', 'two.txt')],
    });

    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', archive], { encoding: 'utf8' });
    expect(listing).toContain('one.txt');
    expect(listing).toContain('two.txt');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/workflow/operations/sevenzip.spec.ts`
Expected: FAIL — cannot resolve `./sevenzip.js`.

- [ ] **Step 3: Write the implementation**

Create `packages/core/src/workflow/operations/sevenzip.ts`:

```ts
// ---------------------------------------------------------------------------
// SyncVault — 7-Zip driver
// ---------------------------------------------------------------------------
// The only place in the codebase that spawns the 7-Zip binary.
//
// Entry names inside the archive are controlled through the WORKING DIRECTORY,
// not through a rename switch — 7-Zip has none. One `7za a` invocation per
// source group, with `cwd = dirname(sourceRoot)` and list-file entries
// relative to that, produces `a/sub/file.txt` inside the archive. A second
// invocation appends to the same archive.
//
// Paths go through a list file (`@list.txt`, UTF-8, `-scsUTF-8`) rather than
// the command line: tens of thousands of paths would blow past the Windows
// 32 767-character command-line limit.
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { SyncVaultError } from '../../models/errors.js';

const execFileAsync = promisify(execFile);

/** A file to place in the archive, and the name it should carry there. */
export interface ArchiveEntry {
  absolutePath: string;
  /** POSIX-style path inside the archive, e.g. `a/sub/file.txt`. */
  entryName: string;
}

/** One 7-Zip invocation: a working directory plus paths relative to it. */
export interface SevenZipGroup {
  cwd: string;
  relativePaths: string[];
}

/**
 * Thrown when no 7-Zip binary could be located.
 *
 * There is deliberately NO fallback to ZIP. A backup tool that quietly
 * changes archive format hands the user a file they did not ask for and
 * cannot find later. Loud failure with an actionable message instead.
 */
export class SevenZipNotFoundError extends SyncVaultError {
  constructor() {
    super(
      '7-Zip binary not found. Install 7-Zip or choose the ZIP format for this job.',
      'SEVENZIP_NOT_FOUND',
    );
    this.name = 'SevenZipNotFoundError';
  }
}

const BINARY_NAMES = process.platform === 'win32' ? ['7za.exe', '7z.exe'] : ['7zz', '7z', '7za'];

const WINDOWS_INSTALL_PATHS = [
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files (x86)\\7-Zip\\7z.exe',
];

function isExecutableFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate the 7-Zip binary. Order: bundled resource → env override → PATH →
 * standard Windows install locations. Returns null when nothing is found.
 */
export function findSevenZip(env: NodeJS.ProcessEnv = process.env): string | null {
  // 1. Bundled via electron-builder extraResources (production).
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resources) {
    for (const name of BINARY_NAMES) {
      const candidate = path.join(resources, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  // 2. Explicit override (also how the specs point at a test binary).
  const override = env['SYNCVAULT_SEVENZIP_PATH'];
  if (override && isExecutableFile(override)) return override;

  // 3. PATH (Linux / dev machines).
  const pathVar = env['PATH'] ?? '';
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    for (const name of BINARY_NAMES) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  // 4. Standard Windows install locations.
  if (process.platform === 'win32') {
    for (const candidate of WINDOWS_INSTALL_PATHS) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  return null;
}

/**
 * Add one group of files to `archivePath`, creating it if absent.
 *
 * @param binary  Path from `findSevenZip()`. Empty string throws.
 */
export async function appendGroupToArchive(
  binary: string,
  archivePath: string,
  group: SevenZipGroup,
): Promise<void> {
  if (!binary || !isExecutableFile(binary)) {
    throw new SevenZipNotFoundError();
  }
  if (group.relativePaths.length === 0) return;

  const listFile = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-7zlist-')), 'list.txt');
  try {
    await fsp.writeFile(listFile, group.relativePaths.join('\n'), 'utf8');
    await execFileAsync(
      binary,
      [
        'a', // add (creates or appends)
        '-t7z',
        '-mx=5', // normal compression — the speed/ratio knee
        '-scsUTF-8', // the list file is UTF-8
        '-bd', // no progress indicator, we are not a TTY
        '-y', // never prompt
        archivePath,
        `@${listFile}`,
      ],
      { cwd: group.cwd, maxBuffer: 8 * 1024 * 1024 },
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SyncVaultError(`7-Zip failed: ${detail}`, 'SEVENZIP_FAILED', { archivePath });
  } finally {
    await fsp.rm(path.dirname(listFile), { recursive: true, force: true });
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/workflow/operations/sevenzip.spec.ts`
Expected: PASS. (This dev host has `/usr/bin/7z`, so the archive cases run for real rather than short-circuiting.)

- [ ] **Step 5: Remove the silent fallback in `pack.ts`**

In `packages/core/src/workflow/operations/pack.ts`, replace the fallback line inside `packFiles`:

```ts
const format: PackFormat = options.format === '7z' ? 'zip' : options.format;
```

with a loud rejection:

```ts
// A '7z' request reaching packFiles is a caller bug: the Sicherung path uses
// `createBackup` (which drives sevenzip.ts directly), and the legacy `pack`
// step no longer offers 7z. Silently writing a ZIP under a .7z name was the
// pre-v0.9 behaviour and is exactly the "silent misbehaviour" the stability
// rules forbid.
if (options.format === '7z') {
  throw new SyncVaultError(
    'packFiles cannot produce 7z archives — use createBackup() instead',
    'PACK_FORMAT_UNSUPPORTED',
    { format: options.format },
  );
}
const format: PackFormat = options.format;
```

- [ ] **Step 6: Add `packEntries` so callers can choose the archive entry names**

`packFiles` derives entry names from a single `sourceRoot`, which cannot
express a multi-source backup (`a/…` plus `b/…`). Split the naming decision
out instead of duplicating the zip/tar writers in `backup.ts`.

In `packages/core/src/workflow/operations/pack.ts` add, above `packFiles`:

```ts
/** A file plus the name it should carry inside the archive. */
export interface PackEntry {
  absolutePath: string;
  /** Forward-slash path inside the archive, e.g. `a/sub/file.txt`. */
  entryName: string;
}

/**
 * Pack an explicit list of (file, entry-name) pairs.
 *
 * `packFiles` is the convenience wrapper that derives entry names from one
 * `sourceRoot`. A Sicherung has several roots and needs the group level in
 * the entry names, so it calls this directly.
 */
export async function packEntries(entries: PackEntry[], options: PackOptions): Promise<string> {
  await fsp.mkdir(options.destDir, { recursive: true });
  if (options.format === '7z') {
    throw new SyncVaultError(
      'packEntries cannot produce 7z archives — use createBackup() instead',
      'PACK_FORMAT_UNSUPPORTED',
      { format: options.format },
    );
  }
  if (options.format === 'zip') {
    return createZipFromEntries(entries, options.outputName, options.destDir);
  }
  const compress = options.format === 'tar.gz' ? zlib.createGzip() : zlib.createBrotliCompress();
  return createTarFromEntries(entries, options, compress);
}
```

Then refactor the existing `createZip` / `writeTarEntries` internals to take a
`PackEntry[]` (they already compute `relPath` from `sourceRoot` — move that
computation into `packFiles`, which becomes:

```ts
export async function packFiles(
  sourcePaths: string[],
  options: PackOptions,
  sourceRoot?: string,
): Promise<string> {
  const entries: PackEntry[] = sourcePaths.map((absolutePath) => ({
    absolutePath,
    entryName: (sourceRoot
      ? path.relative(sourceRoot, absolutePath)
      : path.basename(absolutePath)
    ).replace(/\\/g, '/'),
  }));
  return packEntries(entries, options);
}
```

The existing `PackTooLargeError` size checks stay where they are — they run
per entry and are unaffected by where the entry name came from.

Add a spec case for the new entry point:

```ts
it('honours explicit entry names', async () => {
  const out = await packEntries(
    [{ absolutePath: path.join(tmp, 'f.txt'), entryName: 'a/sub/f.txt' }],
    { format: 'zip', outputName: 'archive', destDir: tmp },
  );
  expect(fs.existsSync(out)).toBe(true);
  // The entry keeps the requested path, not the basename.
  expect(await readZipEntryNames(out)).toContain('a/sub/f.txt');
});
```

Reuse whatever zip-listing helper `pack.spec.ts` already has; add
`readZipEntryNames` if it has none.

- [ ] **Step 7: Update the existing pack spec**

Find the case in `packages/core/src/workflow/operations/pack.spec.ts` that asserts the `7z → zip` fallback and replace it with:

```ts
it('refuses a 7z request instead of silently writing a zip', async () => {
  await expect(
    packFiles([path.join(tmp, 'f.txt')], {
      format: '7z',
      outputName: 'archive',
      destDir: tmp,
    }),
  ).rejects.toMatchObject({ code: 'PACK_FORMAT_UNSUPPORTED' });
});
```

- [ ] **Step 8: Run the full core suite**

Run: `npm run test:core`
Expected: PASS. If another spec depended on the fallback, fix that spec — do not restore the fallback. `packFiles`' existing behaviour must be unchanged: it is now a wrapper, not a rewrite.

- [ ] **Step 9: Commit**

```bash
git add packages/core/src/workflow/operations/sevenzip.ts \
        packages/core/src/workflow/operations/sevenzip.spec.ts \
        packages/core/src/workflow/operations/pack.ts \
        packages/core/src/workflow/operations/pack.spec.ts
git commit -m "feat(backup): drive real 7-Zip and remove the silent 7z-to-zip fallback"
```

---

## Task 5: `createBackup` — one artifact per run

**Files:**

- Create: `packages/core/src/workflow/operations/backup.ts`
- Test: `packages/core/src/workflow/operations/backup.spec.ts`

**Interfaces:**

- Consumes: `resolveArtifactName`, `expandNameTemplate`, `nameTemplatePrefix` (Task 1); `findSevenZip`, `appendGroupToArchive` (Task 4); `packFiles` from `./pack.js`; `copyFiles` from `./copy.js`.
- Produces:
  - `type BackupKind = 'archive' | 'directory'`
  - `interface BackupOptions { destDir: string; nameTemplate: string; packed: boolean; format: '7z' | 'zip' | 'tar.gz'; sourceRoots: string[]; now: Date; }`
  - `interface BackupIoContext { onFileError: (absolutePath: string, err: unknown) => boolean; existsInLedger: (p: string) => boolean; onFile?: (absolutePath: string, index: number, total: number) => void; signal?: AbortSignal; }`
  - `interface BackupArtifactResult { path: string; kind: BackupKind; namePrefix: string; size: number; }`
  - `createBackup(inputPaths: string[], options: BackupOptions, ctx: BackupIoContext): Promise<BackupArtifactResult>`
  - `groupFilesByRoot(inputPaths: string[], sourceRoots: string[]): Map<string, { root: string; files: string[] }>` (exported for its own tests)

- [ ] **Step 1: Write the failing test**

Create `packages/core/src/workflow/operations/backup.spec.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBackup, groupFilesByRoot, type BackupIoContext } from './backup.js';

let tmp: string;
let src: string;
let dest: string;

const AT = new Date(2026, 8, 5, 3, 0, 0);

const ctx: BackupIoContext = {
  onFileError: () => true,
  existsInLedger: () => false,
};

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sv-backup-'));
  src = path.join(tmp, 'src');
  dest = path.join(tmp, 'dest');
  await fsp.mkdir(path.join(src, 'a', 'sub'), { recursive: true });
  await fsp.mkdir(path.join(src, 'b'), { recursive: true });
  await fsp.mkdir(dest, { recursive: true });
  await fsp.writeFile(path.join(src, 'a', 'sub', 'one.txt'), 'one');
  await fsp.writeFile(path.join(src, 'b', 'two.txt'), 'two');
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

function roots(): string[] {
  return [path.join(src, 'a'), path.join(src, 'b')];
}

function inputs(): string[] {
  return [path.join(src, 'a', 'sub', 'one.txt'), path.join(src, 'b', 'two.txt')];
}

describe('groupFilesByRoot', () => {
  it('assigns each file to its root and names the group after the basename', () => {
    const groups = groupFilesByRoot(inputs(), roots());
    expect([...groups.keys()].sort()).toEqual(['a', 'b']);
    expect(groups.get('a')?.files).toEqual([path.join(src, 'a', 'sub', 'one.txt')]);
  });

  it('picks the longest matching root when one nests inside another', () => {
    const nested = [src, path.join(src, 'a')];
    const groups = groupFilesByRoot([path.join(src, 'a', 'sub', 'one.txt')], nested);
    expect(groups.get('a')?.files).toHaveLength(1);
  });

  it('disambiguates two roots with the same basename', () => {
    const dup = [path.join(tmp, 'x', 'data'), path.join(tmp, 'y', 'data')];
    const groups = groupFilesByRoot(
      [path.join(tmp, 'x', 'data', 'f.txt'), path.join(tmp, 'y', 'data', 'g.txt')],
      dup,
    );
    expect([...groups.keys()].sort()).toEqual(['data', 'data_2']);
  });

  it('parks an unmatched file under _unzugeordnet instead of dropping it', () => {
    const groups = groupFilesByRoot([path.join(tmp, 'stray.txt')], roots());
    expect(groups.get('_unzugeordnet')?.files).toEqual([path.join(tmp, 'stray.txt')]);
  });
});

describe('createBackup — unpacked', () => {
  it('creates <dest>/<name>/<group>/<rel> and reports the artifact', async () => {
    const result = await createBackup(
      inputs(),
      {
        destDir: dest,
        nameTemplate: 'meinesicherung_%YYYY%MM%DD',
        packed: false,
        format: '7z',
        sourceRoots: roots(),
        now: AT,
      },
      ctx,
    );

    expect(result.kind).toBe('directory');
    expect(result.namePrefix).toBe('meinesicherung_');
    expect(path.basename(result.path)).toBe('meinesicherung_20260905');
    expect(fs.readFileSync(path.join(result.path, 'a', 'sub', 'one.txt'), 'utf8')).toBe('one');
    expect(fs.readFileSync(path.join(result.path, 'b', 'two.txt'), 'utf8')).toBe('two');
  });

  it('appends _2 for a second run on the same day', async () => {
    const options = {
      destDir: dest,
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      packed: false,
      format: '7z' as const,
      sourceRoots: roots(),
      now: AT,
    };
    const first = await createBackup(inputs(), options, ctx);
    const second = await createBackup(inputs(), options, ctx);
    expect(path.basename(second.path)).toBe('meinesicherung_20260905_2');
    expect(fs.existsSync(path.join(first.path, 'a', 'sub', 'one.txt'))).toBe(true);
  });

  it('removes the half-written run folder when a copy fails', async () => {
    const failing: BackupIoContext = { ...ctx, onFileError: () => false };
    await expect(
      createBackup(
        [...inputs(), path.join(src, 'does-not-exist.txt')],
        {
          destDir: dest,
          nameTemplate: 'meinesicherung_%YYYY%MM%DD',
          packed: false,
          format: '7z',
          sourceRoots: roots(),
          now: AT,
        },
        failing,
      ),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(dest, 'meinesicherung_20260905'))).toBe(false);
  });

  it('stops at a file boundary when the signal aborts', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      createBackup(
        inputs(),
        {
          destDir: dest,
          nameTemplate: 'x_%DD',
          packed: false,
          format: '7z',
          sourceRoots: roots(),
          now: AT,
        },
        { ...ctx, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: 'BACKUP_ABORTED' });
  });
});

describe('createBackup — packed', () => {
  it('writes a .7z whose entries keep the group level', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    const binary = findSevenZip();
    if (!binary) return; // no 7-Zip here — the e2e run covers it

    const result = await createBackup(
      inputs(),
      {
        destDir: dest,
        nameTemplate: 'meinesicherung_%YYYY%MM%DD',
        packed: true,
        format: '7z',
        sourceRoots: roots(),
        now: AT,
      },
      ctx,
    );

    expect(result.kind).toBe('archive');
    expect(path.basename(result.path)).toBe('meinesicherung_20260905.7z');
    expect(result.size).toBeGreaterThan(0);

    const { execFileSync } = await import('node:child_process');
    const listing = execFileSync(binary, ['l', result.path], { encoding: 'utf8' });
    expect(listing).toContain(path.join('a', 'sub', 'one.txt'));
    expect(listing).toContain(path.join('b', 'two.txt'));
  });

  it('leaves no .tmp file behind on success', async () => {
    const { findSevenZip } = await import('./sevenzip.js');
    if (!findSevenZip()) return;

    await createBackup(
      inputs(),
      {
        destDir: dest,
        nameTemplate: 'meinesicherung_%YYYY%MM%DD',
        packed: true,
        format: '7z',
        sourceRoots: roots(),
        now: AT,
      },
      ctx,
    );
    expect(fs.readdirSync(dest).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('writes a zip when the format says zip', async () => {
    const result = await createBackup(
      inputs(),
      {
        destDir: dest,
        nameTemplate: 'meinesicherung_%YYYY%MM%DD',
        packed: true,
        format: 'zip',
        sourceRoots: roots(),
        now: AT,
      },
      ctx,
    );
    expect(path.basename(result.path)).toBe('meinesicherung_20260905.zip');
    expect(fs.existsSync(result.path)).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/workflow/operations/backup.spec.ts`
Expected: FAIL — cannot resolve `./backup.js`.

- [ ] **Step 3: Write the implementation**

Create `packages/core/src/workflow/operations/backup.ts`:

```ts
// ---------------------------------------------------------------------------
// SyncVault — Backup Operation (Sicherung)
// ---------------------------------------------------------------------------
// Produces EXACTLY ONE artifact per run: either a dated archive or a dated
// run folder, both carrying the source-folder level (`a/…`, `b/…`).
//
// Two invariants a backup tool cannot compromise on:
//   1. A partial artifact never survives. Archives are written to `.tmp` and
//      renamed; a failed run folder is removed. Nothing partial reaches the
//      ledger, so nothing partial counts as one of the kept backups.
//   2. Nothing is ever overwritten. The name counter from backup-name.ts
//      resolves collisions with `_2`, `_3`, …
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { SyncVaultError } from '../../models/errors.js';
import { expandNameTemplate, nameTemplatePrefix, resolveArtifactName } from './backup-name.js';
import { appendGroupToArchive, findSevenZip, SevenZipNotFoundError } from './sevenzip.js';
import { packEntries } from './pack.js';
import { copyFiles } from './copy.js';

export type BackupKind = 'archive' | 'directory';

export interface BackupOptions {
  destDir: string;
  nameTemplate: string;
  packed: boolean;
  format: '7z' | 'zip' | 'tar.gz';
  /** Paths of the predecessor `source` steps, used to group the inputs. */
  sourceRoots: string[];
  /** Injected so specs are deterministic. */
  now: Date;
}

export interface BackupIoContext {
  /** Return true to continue after a per-file error, false to abort the run. */
  onFileError: (absolutePath: string, err: unknown) => boolean;
  /** Lets the name counter reserve paths that only exist in the ledger. */
  existsInLedger: (absolutePath: string) => boolean;
  onFile?: (absolutePath: string, index: number, total: number) => void;
  /** Abort at file boundaries — same contract as SyncExecutor (STABILITY-H1). */
  signal?: AbortSignal;
}

/**
 * Named `BackupArtifactResult`, not `BackupResult`: the latter is already
 * exported from `core/src/index.ts` by the *config* backup service.
 */
export interface BackupArtifactResult {
  path: string;
  kind: BackupKind;
  namePrefix: string;
  size: number;
}

const UNASSIGNED_GROUP = '_unzugeordnet';

export class BackupAbortedError extends SyncVaultError {
  constructor() {
    super('Backup aborted before completion', 'BACKUP_ABORTED');
    this.name = 'BackupAbortedError';
  }
}

function extensionFor(o: BackupOptions): string {
  if (!o.packed) return '';
  if (o.format === '7z') return '.7z';
  if (o.format === 'zip') return '.zip';
  return '.tar.gz';
}

/**
 * Map each input file to the longest source root that contains it.
 * Group keys are the root basenames; a duplicate basename gets `_2`, `_3`, …
 * so two folders both called `data` stay distinguishable.
 */
export function groupFilesByRoot(
  inputPaths: string[],
  sourceRoots: string[],
): Map<string, { root: string; files: string[] }> {
  const groups = new Map<string, { root: string; files: string[] }>();

  // Stable group name per root, assigned in the caller's root order.
  const nameOfRoot = new Map<string, string>();
  const used = new Set<string>();
  for (const root of sourceRoots) {
    const base = path.basename(root) || 'root';
    let name = base;
    let n = 2;
    while (used.has(name)) {
      name = `${base}_${n}`;
      n += 1;
    }
    used.add(name);
    nameOfRoot.set(root, name);
    groups.set(name, { root, files: [] });
  }

  // Longest root first, so a nested root wins over its parent.
  const byLength = [...sourceRoots].sort((a, b) => b.length - a.length);

  for (const file of inputPaths) {
    const root = byLength.find((r) => file === r || file.startsWith(r + path.sep));
    const name = root === undefined ? UNASSIGNED_GROUP : nameOfRoot.get(root);
    if (name === undefined || root === undefined) {
      // Should be unreachable; parking beats dropping the file silently.
      const bucket = groups.get(UNASSIGNED_GROUP) ?? { root: '', files: [] };
      bucket.files.push(file);
      groups.set(UNASSIGNED_GROUP, bucket);
      continue;
    }
    const bucket = groups.get(name);
    if (bucket) bucket.files.push(file);
  }

  // Drop roots that contributed nothing, keep a non-empty unassigned bucket.
  for (const [name, bucket] of [...groups]) {
    if (bucket.files.length === 0) groups.delete(name);
  }
  return groups;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new BackupAbortedError();
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function sizeOf(target: string, kind: BackupKind): Promise<number> {
  if (kind === 'archive') return (await fsp.stat(target)).size;
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else total += (await fsp.stat(full)).size;
    }
  };
  await walk(target);
  return total;
}

export async function createBackup(
  inputPaths: string[],
  options: BackupOptions,
  ctx: BackupIoContext,
): Promise<BackupArtifactResult> {
  throwIfAborted(ctx.signal);

  await fsp.mkdir(options.destDir, { recursive: true });

  const expanded = expandNameTemplate(options.nameTemplate, options.now);
  const namePrefix = nameTemplatePrefix(options.nameTemplate);
  const extension = extensionFor(options);

  const target = await resolveArtifactName({
    destDir: options.destDir,
    expandedName: expanded,
    extension,
    existsOnDisk: fileExists,
    existsInLedger: ctx.existsInLedger,
  });

  const groups = groupFilesByRoot(inputPaths, options.sourceRoots);
  const kind: BackupKind = options.packed ? 'archive' : 'directory';

  if (options.packed) {
    await writePackedArtifact(target, groups, options, ctx);
  } else {
    await writeRunFolder(target, groups, ctx);
  }

  return { path: target, kind, namePrefix, size: await sizeOf(target, kind) };
}

/** Archive path: write to `.tmp`, then rename. Never leave a partial archive. */
async function writePackedArtifact(
  target: string,
  groups: Map<string, { root: string; files: string[] }>,
  options: BackupOptions,
  ctx: BackupIoContext,
): Promise<void> {
  const tmpTarget = `${target}.tmp`;
  await fsp.rm(tmpTarget, { force: true });

  try {
    if (options.format === '7z') {
      const binary = findSevenZip();
      if (!binary) throw new SevenZipNotFoundError();
      for (const [name, group] of groups) {
        throwIfAborted(ctx.signal);
        let stagedDir: string | null = null;
        // cwd = the parent of the root, so entries read `<name>/<rel>`.
        // For a group renamed by the duplicate-basename rule the on-disk
        // folder name differs from the group name, so stage it via hardlinks.
        if (path.basename(group.root) !== name) {
          stagedDir = await stageGroupByLink(group.root, name, ctx);
        }
        try {
          await appendGroupToArchive(binary, tmpTarget, {
            cwd: stagedDir ?? path.dirname(group.root),
            relativePaths: group.files.map((f) => path.join(name, path.relative(group.root, f))),
          });
        } finally {
          // The staging tree holds hardlinks, but leaving it behind would
          // litter the user's source volume after every run.
          if (stagedDir) await fsp.rm(stagedDir, { recursive: true, force: true });
        }
      }
    } else {
      // zip / tar.gz: ONE packEntries call for all groups. Calling packFiles
      // once per group would have each call overwrite the previous archive.
      const entries = [...groups].flatMap(([name, group]) =>
        group.files.map((file) => ({
          absolutePath: file,
          entryName: path.posix.join(
            name,
            path.relative(group.root, file).split(path.sep).join('/'),
          ),
        })),
      );
      throwIfAborted(ctx.signal);
      await packEntries(entries, {
        format: options.format,
        outputName: path.basename(tmpTarget),
        destDir: path.dirname(tmpTarget),
      });
    }
    await fsp.rename(tmpTarget, target);
  } catch (err) {
    await fsp.rm(tmpTarget, { force: true });
    throw err;
  }
}

/**
 * Hardlink one group's files into `<tmp>/<groupName>/…` so 7-Zip records the
 * disambiguated name. Only reached when two source roots share a basename.
 * Falls back to copying on EXDEV (cross-device link).
 */
async function stageGroupByLink(
  root: string,
  groupName: string,
  ctx: BackupIoContext,
): Promise<string> {
  const stage = await fsp.mkdtemp(path.join(path.dirname(root), '.sv-stage-'));
  const dir = path.join(stage, groupName);
  await fsp.mkdir(dir, { recursive: true });
  const walk = async (from: string, to: string): Promise<void> => {
    for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isDirectory()) {
        await fsp.mkdir(dst, { recursive: true });
        await walk(src, dst);
        continue;
      }
      try {
        await fsp.link(src, dst);
      } catch (err) {
        if (!ctx.onFileError(src, err)) throw err;
        await fsp.copyFile(src, dst);
      }
    }
  };
  await walk(root, dir);
  return stage;
}

/** Folder path: build the whole tree, remove it entirely if anything fails. */
async function writeRunFolder(
  target: string,
  groups: Map<string, { root: string; files: string[] }>,
  ctx: BackupIoContext,
): Promise<void> {
  await fsp.mkdir(target, { recursive: true });
  try {
    let index = 0;
    const total = [...groups.values()].reduce((n, g) => n + g.files.length, 0);
    for (const [name, group] of groups) {
      throwIfAborted(ctx.signal);
      for (const file of group.files) {
        throwIfAborted(ctx.signal);
        ctx.onFile?.(file, index++, total);
        try {
          // The run folder is brand new, so COPYFILE_EXCL can only fire on a
          // genuine bug — which is exactly when it should fire loudly.
          await copyFiles([file], path.join(target, name), group.root);
        } catch (err) {
          if (!ctx.onFileError(file, err)) throw err;
        }
      }
    }
  } catch (err) {
    await fsp.rm(target, { recursive: true, force: true });
    throw err;
  }
}

/** Remove orphaned `.tmp` artifacts left by a crashed earlier run. */
export async function sweepOrphanTempArtifacts(destDir: string, namePrefix: string): Promise<void> {
  if (!fs.existsSync(destDir)) return;
  for (const entry of await fsp.readdir(destDir)) {
    if (entry.startsWith(namePrefix) && entry.endsWith('.tmp')) {
      await fsp.rm(path.join(destDir, entry), { recursive: true, force: true });
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/workflow/operations/backup.spec.ts`
Expected: PASS.

- [ ] **Step 5: Export and typecheck**

Add to `packages/core/src/index.ts`:

```ts
export {
  createBackup,
  groupFilesByRoot,
  sweepOrphanTempArtifacts,
  BackupAbortedError,
} from './workflow/operations/backup.js';
export type {
  BackupOptions,
  BackupIoContext,
  BackupArtifactResult,
  BackupKind,
} from './workflow/operations/backup.js';
export { planRetention } from './workflow/operations/retention.js';
export type {
  RetentionDecision,
  RetentionGuards,
  RetentionAction,
} from './workflow/operations/retention.js';
export { findSevenZip, SevenZipNotFoundError } from './workflow/operations/sevenzip.js';
```

Run: `npm run typecheck && npm run test:core`
Expected: clean + PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/workflow/operations/backup.ts \
        packages/core/src/workflow/operations/backup.spec.ts \
        packages/core/src/index.ts
git commit -m "feat(backup): add createBackup with source grouping and atomic artifacts"
```

---

## Task 6: Wire the two new step types into schema and executor

**Files:**

- Modify: `packages/core/src/workflow/workflow-types.ts` (the `WorkflowStepType` union)
- Modify: `packages/core/src/models/workflow-schemas.ts` (two config schemas + two union members)
- Modify: `packages/core/src/workflow/workflow-executor.ts` (constructor + two `case` branches)
- Modify: `packages/service/src/server.ts:53-61` (`Repositories`) and `:229` (construction)
- Modify: `packages/service/src/services/sync-engine-service.ts:457`
- Test: `packages/core/src/models/workflow-schemas.spec.ts`, `packages/core/src/workflow/workflow-executor.spec.ts`

**Interfaces:**

- Consumes: everything from Tasks 1–5.
- Produces: workflow steps `{ type: 'backup', config: { destDir, nameTemplate, packed, format } }` and `{ type: 'retention', config: { destDir, keepCount } }`; `WorkflowExecutor` constructor gains a second parameter `backupArtifacts?: BackupArtifactRepository`.

- [ ] **Step 1: Write the failing schema test**

Append to `packages/core/src/models/workflow-schemas.spec.ts`:

```ts
describe('backup + retention steps', () => {
  const backupStep = {
    id: 'backup-1',
    type: 'backup',
    config: {
      destDir: 'd:\\sicherung',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      packed: true,
      format: '7z',
    },
    retryCount: 3,
    retryDelayMs: 5000,
  };

  it('accepts a backup step', () => {
    expect(WorkflowStepSchema.safeParse(backupStep).success).toBe(true);
  });

  it('rejects an unknown key inside the backup config', () => {
    const bad = { ...backupStep, config: { ...backupStep.config, sneaky: 1 } };
    expect(WorkflowStepSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects a name template containing a path traversal', () => {
    const bad = { ...backupStep, config: { ...backupStep.config, nameTemplate: '..\\..\\evil' } };
    expect(WorkflowStepSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects an empty name template', () => {
    const bad = { ...backupStep, config: { ...backupStep.config, nameTemplate: '' } };
    expect(WorkflowStepSchema.safeParse(bad).success).toBe(false);
  });

  it('accepts a retention step and defaults keepCount to 0', () => {
    const parsed = WorkflowStepSchema.safeParse({
      id: 'retention-1',
      type: 'retention',
      config: { destDir: 'd:\\sicherung' },
      retryCount: 0,
      retryDelayMs: 5000,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'retention') {
      expect(parsed.data.config.keepCount).toBe(0);
    }
  });

  it('rejects a keepCount beyond 999', () => {
    expect(
      WorkflowStepSchema.safeParse({
        id: 'retention-1',
        type: 'retention',
        config: { destDir: 'd:\\sicherung', keepCount: 1000 },
        retryCount: 0,
        retryDelayMs: 5000,
      }).success,
    ).toBe(false);
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npx vitest run packages/core/src/models/workflow-schemas.spec.ts`
Expected: FAIL — `backup` is not a member of the discriminated union.

- [ ] **Step 3: Extend the type union and the schemas**

`packages/core/src/workflow/workflow-types.ts` — add to `WorkflowStepType`:

```ts
  | 'backup'
  | 'retention'
```

`packages/core/src/models/workflow-schemas.ts` — import the validator and add two config schemas next to `PackConfigSchema`:

```ts
import { assertValidNameTemplate } from '../workflow/operations/backup-name.js';

const BackupConfigSchema = z
  .object({
    /** Destination directory the artifact is written into. */
    destDir: OptionalSafePathSchema,
    /** Filename pattern with date tokens, e.g. `meinesicherung_%YYYY%MM%DD`. */
    nameTemplate: z
      .string()
      .min(1)
      .max(200)
      .refine(
        (t) => {
          try {
            assertValidNameTemplate(t);
            return true;
          } catch {
            return false;
          }
        },
        { message: 'Name template would not produce a safe filename' },
      ),
    /** false = a dated run folder instead of an archive. */
    packed: z.boolean().default(true),
    format: z.enum(['7z', 'zip', 'tar.gz']).default('7z'),
  })
  .strict();

const RetentionConfigSchema = z
  .object({
    destDir: OptionalSafePathSchema,
    /** How many of the newest to keep. 0 = unlimited. */
    keepCount: z.number().int().min(0).max(999).default(0),
  })
  .strict();
```

And two members in `WorkflowStepSchema`, after the `pack` member:

```ts
  z
    .object({
      ...CommonStepFields,
      type: z.literal('backup'),
      config: BackupConfigSchema,
    })
    .strict(),
  z
    .object({
      ...CommonStepFields,
      type: z.literal('retention'),
      config: RetentionConfigSchema.default({}),
    })
    .strict(),
```

Note: `BackupConfigSchema` gets **no** `.default({})` — a backup step without a name template is a configuration error, not something to fill in silently.

- [ ] **Step 4: Run the schema test**

Run: `npx vitest run packages/core/src/models/workflow-schemas.spec.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing executor test**

Append to `packages/core/src/workflow/workflow-executor.spec.ts`:

```ts
describe('backup + retention steps (Sicherung)', () => {
  it('creates one artifact and records it in the ledger', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const workflow: Workflow = {
      id: 'wf1',
      name: 'meinesicherung',
      description: '',
      enabled: true,
      triggers: [],
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
      createdAt: 0,
      updatedAt: 0,
    };

    await executor.execute(workflow, 'run-1');

    const rows = ledger.listByWorkflow('wf1');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('directory');
    expect(fs.existsSync(rows[0]!.path)).toBe(true);
  });

  it('retention deletes surplus artifacts and reports success even when a guard blocks', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    // Two real artifacts plus one row pointing outside destDir.
    const keep = path.join(dest, 'sich_20260905');
    const drop = path.join(dest, 'sich_20260904');
    fs.mkdirSync(keep, { recursive: true });
    fs.mkdirSync(drop, { recursive: true });
    ledger.insert({
      id: 'k',
      workflowId: 'wf1',
      runId: 'r',
      path: keep,
      kind: 'directory',
      namePrefix: 'sich_',
      destDir: dest,
      size: 0,
      createdAt: 200,
    });
    ledger.insert({
      id: 'd',
      workflowId: 'wf1',
      runId: 'r',
      path: drop,
      kind: 'directory',
      namePrefix: 'sich_',
      destDir: dest,
      size: 0,
      createdAt: 100,
    });

    const workflow: Workflow = {
      id: 'wf1',
      name: 'meinesicherung',
      description: '',
      enabled: true,
      triggers: [],
      steps: [
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 1 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [],
      createdAt: 0,
      updatedAt: 0,
    };

    const result = await executor.execute(workflow, 'run-2');

    expect(result.success).toBe(true);
    expect(fs.existsSync(keep)).toBe(true);
    expect(fs.existsSync(drop)).toBe(false);
    expect(ledger.listByWorkflow('wf1').map((a) => a.id)).toEqual(['k']);
  });

  it('never deletes without a ledger repository', async () => {
    const executor = new WorkflowExecutor(); // no repository injected
    const orphan = path.join(dest, 'sich_20260901');
    fs.mkdirSync(orphan, { recursive: true });

    const workflow: Workflow = {
      id: 'wf1',
      name: 'x',
      description: '',
      enabled: true,
      triggers: [],
      steps: [
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 1 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [],
      createdAt: 0,
      updatedAt: 0,
    };

    const logs: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(`${e.level}:${e.message}`));
    const result = await executor.execute(workflow, 'run-3');

    expect(result.success).toBe(true);
    expect(fs.existsSync(orphan)).toBe(true);
    expect(logs.some((l) => l.startsWith('warn') && l.includes('ledger'))).toBe(true);
  });
});
```

Add the imports this block needs at the top of the spec file: `fs`, `path`, `createDatabase`, `BackupArtifactRepository`, `StepLogEvent`, and `srcA` / `dest` tmp dirs created in a `beforeEach` following the file's existing conventions.

- [ ] **Step 6: Run it and watch it fail**

Run: `npx vitest run packages/core/src/workflow/workflow-executor.spec.ts`
Expected: FAIL — `WorkflowExecutor` takes one argument; `backup` hits the default branch.

- [ ] **Step 7: Extend the executor**

`packages/core/src/workflow/workflow-executor.ts` — constructor:

```ts
  /**
   * @param allowedRoots    Path-policy allowlist, see `safe()`.
   * @param backupArtifacts Ledger for Sicherung steps. WITHOUT it the
   *   `retention` step refuses every deletion and warns — deleting without
   *   bookkeeping is the one failure mode a backup tool must not have.
   */
  constructor(
    private readonly allowedRoots?: string[],
    private readonly backupArtifacts?: BackupArtifactRepository,
  ) {
    super();
  }
```

Two `case` branches, placed after `case 'pack'`:

```ts
      case 'backup': {
        const destDir = cfgStr(cfg['destDir']);
        const nameTemplate = cfgStr(cfg['nameTemplate']);
        if (!destDir || !nameTemplate) {
          throw new SyncVaultError(
            'backup step needs destDir and nameTemplate',
            'BACKUP_CONFIG_INCOMPLETE',
          );
        }
        const safeDest = this.safe(destDir);
        const safeInputs = this.safeAll(inputPaths);
        const sourceRoots = this.resolveSourceRoots(step, workflow).map((r) => this.safe(r));
        const packed = cfg['packed'] !== false;
        const format = (typeof cfg['format'] === 'string' ? cfg['format'] : '7z') as
          | '7z'
          | 'zip'
          | 'tar.gz';

        await sweepOrphanTempArtifacts(safeDest, nameTemplatePrefix(nameTemplate));

        this.emitStepLog(
          runId,
          step.id,
          `Creating ${packed ? format : 'unpacked'} backup of ${safeInputs.length} file(s)`,
        );

        const result = await createBackup(
          safeInputs,
          { destDir: safeDest, nameTemplate, packed, format, sourceRoots, now: new Date() },
          {
            onFileError: (file, err) => {
              // Per-file errors must not abort the whole job.
              this.emitStepLog(runId, step.id, `Skipped ${file}: ${String(err)}`, 'warn');
              return true;
            },
            existsInLedger: (p) => this.backupArtifacts?.findByPath(p) != null,
          },
        );

        this.backupArtifacts?.insert({
          id: `ba-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          workflowId: workflow.id,
          runId,
          path: result.path,
          kind: result.kind,
          namePrefix: result.namePrefix,
          destDir: safeDest,
          size: result.size,
          createdAt: Date.now(),
        });

        this.emitStepLog(runId, step.id, `Created backup: ${result.path}`);
        return [result.path];
      }

      case 'retention': {
        const keepCount = typeof cfg['keepCount'] === 'number' ? cfg['keepCount'] : 0;
        if (keepCount <= 0) {
          this.emitStepLog(runId, step.id, 'Retention disabled (keep all)');
          return inputPaths;
        }
        if (!this.backupArtifacts) {
          this.emitStepLog(
            runId,
            step.id,
            'Retention skipped: no backup ledger available — refusing to delete without bookkeeping',
            'warn',
          );
          return inputPaths;
        }

        const rows = this.backupArtifacts.listByWorkflow(workflow.id);
        const decisions = planRetention(rows, keepCount, {
          isInsideDestDir: (artifactPath, destDir) => {
            try {
              const canonicalDir = this.safe(destDir);
              const canonicalPath = this.safe(artifactPath);
              const rel = path.relative(canonicalDir, canonicalPath);
              return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
            } catch {
              return false;
            }
          },
          existsOnDisk: (artifactPath, kind) => {
            try {
              const stat = fs.statSync(artifactPath);
              return kind === 'directory' ? stat.isDirectory() : stat.isFile();
            } catch {
              return false;
            }
          },
        });

        for (const decision of decisions) {
          if (decision.action === 'keep') continue;
          if (decision.action === 'skip-guard') {
            this.emitStepLog(
              runId,
              step.id,
              `Retention refused ${decision.artifact.path}: ${decision.reason ?? 'guard'}`,
              'warn',
            );
            continue;
          }
          if (decision.action === 'skip-missing') {
            this.backupArtifacts.deleteById(decision.artifact.id);
            this.emitStepLog(
              runId,
              step.id,
              `Backup already gone, dropped its ledger entry: ${decision.artifact.path}`,
              'warn',
            );
            continue;
          }
          try {
            await fsp.rm(decision.artifact.path, {
              recursive: decision.artifact.kind === 'directory',
              force: false,
            });
            // Ledger row falls only after the deletion actually succeeded.
            this.backupArtifacts.deleteById(decision.artifact.id);
            this.emitStepLog(runId, step.id, `Removed old backup: ${decision.artifact.path}`);
          } catch (err) {
            // Never fail the step: the backup itself succeeded, and reporting
            // a good backup as a failed run would be worse than a warning.
            this.emitStepLog(
              runId,
              step.id,
              `Could not remove ${decision.artifact.path}: ${String(err)}`,
              'error',
            );
          }
        }
        return inputPaths;
      }
```

Add the helper that finds the predecessor source roots, next to `resolveDestPath`:

```ts
  /**
   * Paths of the `source` steps feeding this step. `createBackup` needs them
   * to reconstruct the per-source folder level, which the flat `inputPaths`
   * list alone cannot express.
   */
  private resolveSourceRoots(step: WorkflowStep, workflow: Workflow): string[] {
    const roots: string[] = [];
    for (const edge of workflow.edges.filter((e) => e.to === step.id)) {
      const predecessor = workflow.steps.find((s) => s.id === edge.from);
      if (predecessor?.type !== 'source') continue;
      const p = cfgStr(predecessor.config['path'] ?? predecessor.config['localPath']);
      if (p) roots.push(p);
    }
    return roots;
  }
```

Plus the imports: `fs`, `fsp`, `path`, `createBackup`, `sweepOrphanTempArtifacts`, `nameTemplatePrefix`, `planRetention`, `SyncVaultError`, and `type BackupArtifactRepository`.

- [ ] **Step 8: Run the executor test**

Run: `npm run test:core`
Expected: PASS.

- [ ] **Step 9: Register the repository in the service**

`packages/service/src/server.ts` — add to `Repositories` (line 53):

```ts
backupArtifacts: BackupArtifactRepository;
```

and to the construction block (line 229):

```ts
    backupArtifacts: new BackupArtifactRepository(db),
```

`packages/service/src/services/sync-engine-service.ts:457`:

```ts
const executor = new WorkflowExecutor(allowedRoots, this.repos.backupArtifacts);
```

- [ ] **Step 10: Rebuild core, run the service suite**

Run: `npm run build --workspace=@syncvault/core && npm run test:service`
Expected: PASS. (The core rebuild is required — service specs read core from `dist/`.)

- [ ] **Step 11: Commit**

```bash
npm run ci:local:ci
git add packages/core/src/workflow/workflow-types.ts \
        packages/core/src/models/workflow-schemas.ts \
        packages/core/src/models/workflow-schemas.spec.ts \
        packages/core/src/workflow/workflow-executor.ts \
        packages/core/src/workflow/workflow-executor.spec.ts \
        packages/service/src/server.ts \
        packages/service/src/services/sync-engine-service.ts
git commit -m "feat(workflow): add backup and retention step types"
```

---

## Task 7: Expose both nodes in the pipeline editor

Checklist items 4–6 from `docs/patterns.md:160`. Skipping this creates exactly the drift the checklist exists to prevent: a stored workflow the UI cannot render.

**Files:**

- Modify: `packages/app/src/renderer/pipeline/types.ts:19-26`
- Modify: `packages/app/src/renderer/pipeline/node-registry.ts` (after `packAction`, and the export list at `:362`)
- Modify: `packages/app/src/renderer/pipeline/compiler.ts:465` and `:643`
- Test: `packages/app/src/renderer/pipeline/compiler.spec.ts`

**Interfaces:**

- Consumes: the step types from Task 6.
- Produces: node types `'backup-action'` and `'retention-action'`.

- [ ] **Step 1: Write the failing test**

Append to `packages/app/src/renderer/pipeline/compiler.spec.ts`. Note that
`mapNodeTypeToStepType` is **private** — the file exports `compilePipeline`,
`decompilePipeline`, `compileWorkflow` and `decompileWorkflow`, so the test
goes through `compileWorkflow(nodes, edges, metadata)`:

```ts
import { compileWorkflow } from './compiler.js';

describe('backup + retention nodes', () => {
  function node(id: string, nodeType: string, config: Record<string, unknown>) {
    return {
      id,
      type: 'pipelineNode',
      position: { x: 0, y: 0 },
      data: {
        category: 'action' as const,
        nodeType,
        label: nodeType,
        icon: 'archive',
        config,
        isConfigured: true,
      },
    };
  }

  const metadata = { name: 'meinesicherung', description: '', enabled: true, triggers: [] };

  it('compiles the backup node to a backup step, config intact', () => {
    const nodes = [
      node('backup-1', 'backup-action', {
        destDir: 'd:\\sicherung',
        nameTemplate: 'meinesicherung_%YYYY%MM%DD',
        packed: true,
        format: '7z',
      }),
    ];
    const payload = compileWorkflow(nodes, [], metadata);
    expect(payload.steps[0]?.type).toBe('backup');
    expect(payload.steps[0]?.config['nameTemplate']).toBe('meinesicherung_%YYYY%MM%DD');
  });

  it('compiles the retention node to a retention step', () => {
    const nodes = [
      node('retention-1', 'retention-action', { destDir: 'd:\\sicherung', keepCount: 3 }),
    ];
    const payload = compileWorkflow(nodes, [], metadata);
    expect(payload.steps[0]?.type).toBe('retention');
    expect(payload.steps[0]?.config['keepCount']).toBe(3);
  });

  it('preserves an on-success edge between the two', () => {
    const nodes = [
      node('backup-1', 'backup-action', {
        destDir: 'd:\\s',
        nameTemplate: 'x',
        packed: true,
        format: '7z',
      }),
      node('retention-1', 'retention-action', { destDir: 'd:\\s', keepCount: 3 }),
    ];
    const edges = [
      { id: 'e1', source: 'backup-1', target: 'retention-1', data: { condition: 'on-success' } },
    ];
    const payload = compileWorkflow(nodes, edges, metadata);
    expect(payload.edges[0]?.condition).toBe('on-success');
  });

  it('round-trips through decompileWorkflow without losing the node types', () => {
    const nodes = [
      node('backup-1', 'backup-action', {
        destDir: 'd:\\s',
        nameTemplate: 'x',
        packed: true,
        format: '7z',
      }),
    ];
    const payload = compileWorkflow(nodes, [], metadata);
    const back = decompileWorkflow({ id: 'wf1', createdAt: 0, updatedAt: 0, ...payload } as never);
    expect(back.nodes[0]?.data.nodeType).toBe('backup-action');
  });
});
```

Match the exact `Node<PipelineNodeData>` / `Edge` shapes the surrounding tests
in this file already build — the sketch above shows the fields that matter, not
necessarily every field the types require. `decompileWorkflow` also needs the
two node types added to its step-type → node-type reverse mapping; if the
round-trip test fails, that reverse map is the place to fix it.

- [ ] **Step 2: Run it and watch it fail**

Run: `npx vitest run packages/app/src/renderer/pipeline/compiler.spec.ts`
Expected: FAIL — the compiled step type comes back as `'backup-action'`, because `mapNodeTypeToStepType` has no entry and falls through to `?? nodeType` (`compiler.ts:657`).

- [ ] **Step 3: Extend the three pipeline files**

`types.ts` — extend `ActionType`:

```ts
  | 'pack-action'
  | 'backup-action'
  | 'retention-action'
  | 'wait-action';
```

`node-registry.ts` — after `packAction`:

```ts
const backupAction: NodeDefinition = {
  type: 'backup-action',
  category: 'action',
  labelKey: 'pipeline.nodes.backupAction',
  descriptionKey: 'pipeline.nodes.backupActionDesc',
  icon: 'shield',
  group: 'transforms',
  configFields: [
    { key: 'destDir', labelKey: 'pipeline.config.destDir', type: 'path', required: true },
    {
      key: 'nameTemplate',
      labelKey: 'pipeline.config.nameTemplate',
      type: 'text',
      required: true,
      placeholder: 'sicherung_%YYYY%MM%DD',
    },
    { key: 'packed', labelKey: 'pipeline.config.packed', type: 'checkbox', defaultValue: true },
    {
      key: 'format',
      labelKey: 'pipeline.config.packFormat',
      type: 'select',
      defaultValue: '7z',
      options: [
        { value: '7z', labelKey: 'pipeline.config.packFormat7z' },
        { value: 'zip', labelKey: 'pipeline.config.packFormatZip' },
        { value: 'tar.gz', labelKey: 'pipeline.config.packFormatTarGz' },
      ],
    },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action'],
};

const retentionAction: NodeDefinition = {
  type: 'retention-action',
  category: 'action',
  labelKey: 'pipeline.nodes.retentionAction',
  descriptionKey: 'pipeline.nodes.retentionActionDesc',
  icon: 'trash',
  group: 'transforms',
  configFields: [
    { key: 'destDir', labelKey: 'pipeline.config.destDir', type: 'path', required: true },
    {
      key: 'keepCount',
      labelKey: 'pipeline.config.keepCount',
      type: 'number',
      defaultValue: 0,
    },
  ],
  validPredecessors: ['action'],
  validSuccessors: [],
};
```

and add `backupAction, retentionAction,` to the exported registry array at line 362.

`compiler.ts` — add to `mapNodeTypeToStepType` (line 643):

```ts
    'backup-action': 'backup',
    'retention-action': 'retention',
```

and a `case` alongside `case 'pack':` (line 465) that passes the config through unchanged, matching the neighbouring cases' shape.

Checklist item 7 (`pipeline/templates.ts`) needs **no change** — none of the
three templates (`simple-backup`, `photo-archive`, `blank`) emits a
`pack-action` node, so none of them gains a backup node either. Confirm with
`grep -n "pack-action" packages/app/src/renderer/pipeline/templates.ts`
returning nothing, then move on. Skipping the confirmation is how the drift
the checklist exists to prevent gets in.

- [ ] **Step 4: Run the test**

Run: `npx vitest run packages/app/src/renderer/pipeline/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/app/src/renderer/pipeline/types.ts \
        packages/app/src/renderer/pipeline/node-registry.ts \
        packages/app/src/renderer/pipeline/compiler.ts \
        packages/app/src/renderer/pipeline/compiler.spec.ts
git commit -m "feat(pipeline): add backup and retention nodes to the editor"
```

---

## Task 8: The `backup` mode in the job mapping

**Files:**

- Modify: `packages/app/src/renderer/pages/simple-job-mapping.ts`
- Test: `packages/app/src/renderer/pages/simple-job-mapping.spec.ts`

**Interfaces:**

- Consumes: `assertValidNameTemplate`, `expandNameTemplate` from `@syncvault/core`.
- Produces:
  - `SimpleMode` becomes `'copy' | 'mirror' | 'two-way' | 'backup'`
  - `SimpleJobForm` gains `packed: boolean`, `packFormat: '7z' | 'zip' | 'tar.gz'`, `nameTemplate: string`, `keepCount: number`
  - `previewBackupPath(f: SimpleJobForm, at: Date): string`
  - `workflowToSimpleForm(w: Workflow): SimpleJobForm | null`

- [ ] **Step 1: Write the failing test**

Append to `packages/app/src/renderer/pages/simple-job-mapping.spec.ts`:

```ts
describe('backup mode', () => {
  function form(): SimpleJobForm {
    return {
      ...defaultSimpleForm(),
      name: 'meinesicherung',
      sources: ['c:\\a', 'c:\\b'],
      destination: 'd:\\sicherung',
      mode: 'backup',
      when: 'schedule',
      cron: '0 3 * * *',
      packed: true,
      packFormat: '7z',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      keepCount: 3,
    };
  }

  it('compiles to source-per-folder → backup → retention', () => {
    const built = buildJobPayload(form());
    expect(built.kind).toBe('workflow');
    if (built.kind !== 'workflow') return;

    expect(built.payload.steps.map((s) => s.type)).toEqual([
      'source',
      'source',
      'backup',
      'retention',
    ]);
  });

  it('joins backup to retention with an on-success edge', () => {
    const built = buildJobPayload(form());
    if (built.kind !== 'workflow') return;
    const edge = built.payload.edges.find((e) => e.to === 'retention-1');
    expect(edge?.from).toBe('backup-1');
    expect(edge?.condition).toBe('on-success');
  });

  it('carries the template, format and keep count into the step configs', () => {
    const built = buildJobPayload(form());
    if (built.kind !== 'workflow') return;
    const backup = built.payload.steps.find((s) => s.id === 'backup-1');
    const retention = built.payload.steps.find((s) => s.id === 'retention-1');
    expect(backup?.config).toMatchObject({
      destDir: 'd:\\sicherung',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      packed: true,
      format: '7z',
    });
    expect(retention?.config).toMatchObject({ destDir: 'd:\\sicherung', keepCount: 3 });
  });

  it('stays a workflow even with a single source folder', () => {
    const built = buildJobPayload({ ...form(), sources: ['c:\\a'] });
    expect(built.kind).toBe('workflow');
  });

  it('sets packed false for the unpacked choice', () => {
    const built = buildJobPayload({ ...form(), packed: false });
    if (built.kind !== 'workflow') return;
    expect(built.payload.steps.find((s) => s.id === 'backup-1')?.config).toMatchObject({
      packed: false,
    });
  });

  it('previews the next artifact path', () => {
    expect(previewBackupPath(form(), new Date(2026, 8, 5))).toBe(
      'd:\\sicherung\\meinesicherung_20260905.7z',
    );
  });

  it('previews a folder path when unpacked', () => {
    expect(previewBackupPath({ ...form(), packed: false }, new Date(2026, 8, 5))).toBe(
      'd:\\sicherung\\meinesicherung_20260905',
    );
  });
});

describe('backup mode validation', () => {
  const base = {
    ...defaultSimpleForm(),
    name: 'x',
    sources: ['c:\\a'],
    destination: 'd:\\s',
    mode: 'backup' as const,
  };

  it('rejects an empty name template', () => {
    expect(validateSimpleForm({ ...base, nameTemplate: '' }).nameTemplate).toBeTruthy();
  });

  it('rejects a template with a forbidden character', () => {
    expect(validateSimpleForm({ ...base, nameTemplate: 'a:b' }).nameTemplate).toBeTruthy();
  });

  it('rejects a keep count above 999', () => {
    expect(validateSimpleForm({ ...base, keepCount: 1000 }).keepCount).toBeTruthy();
  });

  it('rejects a destination inside one of the sources', () => {
    // Otherwise the second run backs up the first run's backup.
    const errors = validateSimpleForm({ ...base, sources: ['c:\\a'], destination: 'c:\\a\\sich' });
    expect(errors.destination).toBeTruthy();
  });
});

describe('workflowToSimpleForm', () => {
  it('reads a stored Sicherung workflow back into the form', () => {
    const built = buildJobPayload({
      ...defaultSimpleForm(),
      name: 'meinesicherung',
      sources: ['c:\\a'],
      destination: 'd:\\sicherung',
      mode: 'backup',
      when: 'schedule',
      cron: '0 3 * * *',
      packed: true,
      packFormat: '7z',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      keepCount: 3,
    });
    if (built.kind !== 'workflow') return;

    const back = workflowToSimpleForm({
      id: 'wf1',
      createdAt: 0,
      updatedAt: 0,
      ...built.payload,
    } as unknown as Workflow);

    expect(back?.mode).toBe('backup');
    expect(back?.nameTemplate).toBe('meinesicherung_%YYYY%MM%DD');
    expect(back?.keepCount).toBe(3);
    expect(back?.sources).toEqual(['c:\\a']);
  });

  it('reads a legacy zip workflow as an unlimited-retention backup', () => {
    const legacy = {
      id: 'wf-old',
      name: 'alt',
      description: '',
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
      triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { type: 'local', path: 'c:\\a' },
          retryCount: 0,
          retryDelayMs: 5000,
        },
        {
          id: 'pack-1',
          type: 'pack',
          config: { format: 'zip', outputName: 'alt.zip' },
          retryCount: 3,
          retryDelayMs: 5000,
        },
        {
          id: 'dest-1',
          type: 'destination',
          config: { type: 'local', path: 'd:\\alt' },
          retryCount: 0,
          retryDelayMs: 5000,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'pack-1', condition: 'always' },
        { id: 'e2', from: 'pack-1', to: 'dest-1', condition: 'always' },
      ],
    } as unknown as Workflow;

    const back = workflowToSimpleForm(legacy);
    expect(back?.mode).toBe('backup');
    expect(back?.packed).toBe(true);
    expect(back?.packFormat).toBe('zip');
    expect(back?.keepCount).toBe(0);
    expect(back?.nameTemplate).toBe('alt');
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npx vitest run packages/app/src/renderer/pages/simple-job-mapping.spec.ts`
Expected: FAIL — `'backup'` is not a `SimpleMode`.

- [ ] **Step 3: Rewrite the mode in the mapping**

In `packages/app/src/renderer/pages/simple-job-mapping.ts`:

```ts
import { assertValidNameTemplate, expandNameTemplate } from '@syncvault/core';

export type SimpleMode = 'copy' | 'mirror' | 'two-way' | 'backup';
```

Extend `SimpleJobForm`:

```ts
/** Backup mode: pack the sources into one archive (false = dated folder). */
packed: boolean;
packFormat: '7z' | 'zip' | 'tar.gz';
/** Filename pattern with date tokens. */
nameTemplate: string;
/** Backups to keep. 0 = unlimited. */
keepCount: number;
```

and `defaultSimpleForm()`:

```ts
    packed: true,
    packFormat: '7z',
    nameTemplate: '',
    keepCount: 3,
```

Replace the whole `if (f.mode === 'zip')` block in `buildJobPayload` with:

```ts
// ── Sicherung → workflow: source(s) → backup → retention ──────────────────
if (f.mode === 'backup') {
  const backupId = 'backup-1';
  const retentionId = 'retention-1';
  const steps: CreateWorkflowPayload['steps'] = [];
  const edges: CreateWorkflowPayload['edges'] = [];
  const srcList = sources.length > 0 ? sources : [''];

  srcList.forEach((p, i) => {
    const id = `source-${i + 1}`;
    steps.push(sourceStep(id, p));
    edges.push({ id: `e-${id}-${backupId}`, from: id, to: backupId, condition: 'always' });
  });

  steps.push({
    id: backupId,
    type: 'backup',
    config: {
      destDir: destPath,
      nameTemplate: f.nameTemplate.trim() || name || 'backup',
      packed: f.packed,
      format: f.packFormat,
    },
    retryCount: 3,
    retryDelayMs: 5000,
  });

  steps.push({
    id: retentionId,
    type: 'retention',
    config: { destDir: destPath, keepCount: f.keepCount },
    retryCount: 0,
    retryDelayMs: 5000,
  });

  // on-success, NOT always: a failed pack must never trigger a prune.
  edges.push({
    id: `e-${backupId}-${retentionId}`,
    from: backupId,
    to: retentionId,
    condition: 'on-success',
  });

  return {
    kind: 'workflow',
    payload: { name, description: '', steps, edges, triggers, enabled: true },
  };
}
```

Add the preview helper (used by both the page and its spec, so there is only one expansion implementation):

```ts
const EXTENSION: Record<SimpleJobForm['packFormat'], string> = {
  '7z': '.7z',
  zip: '.zip',
  'tar.gz': '.tar.gz',
};

/** The path the next run would write. Drives the live preview line. */
export function previewBackupPath(f: SimpleJobForm, at: Date): string {
  const template = f.nameTemplate.trim() || f.name.trim() || 'backup';
  const expanded = expandNameTemplate(template, at);
  const ext = f.packed ? EXTENSION[f.packFormat] : '';
  const dest = f.destination.trim().replace(/[\\/]+$/, '');
  const sep = dest.includes('\\') ? '\\' : '/';
  return `${dest}${sep}${expanded}${ext}`;
}
```

Extend `validateSimpleForm` with the backup-only rules:

```ts
if (f.mode === 'backup') {
  const template = f.nameTemplate.trim();
  if (!template) {
    e.nameTemplate = 'simpleJob.error.nameTemplate';
  } else {
    try {
      assertValidNameTemplate(template);
    } catch {
      e.nameTemplate = 'simpleJob.error.nameTemplateInvalid';
    }
  }
  if (!Number.isInteger(f.keepCount) || f.keepCount < 0 || f.keepCount > 999) {
    e.keepCount = 'simpleJob.error.keepCount';
  }
  const dest = f.destination.trim();
  if (dest && sources.some((s) => dest.startsWith(s + '\\') || dest.startsWith(s + '/'))) {
    // Otherwise run 2 backs up run 1's backup, and so on.
    e.destination = 'simpleJob.error.destInsideSource';
  }
}
```

Add `workflowToSimpleForm`, mapping both the new shape and the legacy `pack` shape:

```ts
/**
 * Read a stored workflow back into the builder form.
 *
 * Handles two shapes: the current `backup` + `retention` pair, and the legacy
 * `pack` + `destination` pair written by the pre-v0.9 "Zip-Backup" mode. The
 * legacy shape maps to an unlimited-retention backup whose name template is
 * the old static output name — it keeps running exactly as before.
 */
export function workflowToSimpleForm(w: Workflow): SimpleJobForm | null {
  const sources = w.steps
    .filter((s) => s.type === 'source')
    .map((s) => cfgString(s.config['path']))
    .filter(Boolean);
  if (sources.length === 0) return null;

  const backup = w.steps.find((s) => s.type === 'backup');
  const retention = w.steps.find((s) => s.type === 'retention');
  const pack = w.steps.find((s) => s.type === 'pack');
  const destination = w.steps.find((s) => s.type === 'destination');

  const schedule = w.triggers.find((t) => t.type === TriggerType.Schedule);
  const base: SimpleJobForm = {
    ...defaultSimpleForm(),
    name: w.name,
    sources,
    mode: 'backup',
    when: schedule ? 'schedule' : 'manual',
    cron: schedule && schedule.type === TriggerType.Schedule ? schedule.cron : '0 3 * * *',
  };

  if (backup) {
    return {
      ...base,
      destination: cfgString(backup.config['destDir']),
      packed: backup.config['packed'] !== false,
      packFormat: (cfgString(backup.config['format']) || '7z') as SimpleJobForm['packFormat'],
      nameTemplate: cfgString(backup.config['nameTemplate']),
      keepCount:
        typeof retention?.config['keepCount'] === 'number' ? retention.config['keepCount'] : 0,
    };
  }

  if (pack) {
    const outputName = cfgString(pack.config['outputName']) || w.name;
    return {
      ...base,
      destination: destination ? cfgString(destination.config['path']) : '',
      packed: true,
      packFormat: (cfgString(pack.config['format']) || 'zip') as SimpleJobForm['packFormat'],
      // The old name was static; as a template it is a pure literal.
      nameTemplate: outputName.replace(/\.(zip|7z|tar\.gz)$/i, ''),
      keepCount: 0,
    };
  }

  return null;
}

function cfgString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
```

Finally rename the template entry in `SIMPLE_TEMPLATES`:

```ts
  {
    id: 'backup',
    icon: '🛡️',
    labelKey: 'simpleJob.tpl.backup',
    descKey: 'simpleJob.tpl.backupDesc',
    apply: { mode: 'backup', when: 'schedule', cron: '0 3 * * *' },
  },
```

- [ ] **Step 4: Run the test**

Run: `npm run build --workspace=@syncvault/core && npx vitest run packages/app/src/renderer/pages/simple-job-mapping.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/app/src/renderer/pages/simple-job-mapping.ts \
        packages/app/src/renderer/pages/simple-job-mapping.spec.ts
git commit -m "feat(jobs): replace the zip mode with the Sicherung mode"
```

---

## Task 9: The builder UI and five locales

**Files:**

- Modify: `packages/app/src/renderer/pages/SimpleJobBuilderPage.tsx`
- Modify: `packages/app/src/renderer/i18n/locales/{de,en,it,fr,es}.json`
- Test: `packages/app/src/renderer/pages/SimpleJobBuilderPage.spec.tsx`

**Interfaces:**

- Consumes: `previewBackupPath`, the extended `SimpleJobForm`, `validateSimpleForm` (Task 8).
- Produces: no new exports.

- [ ] **Step 1: Write the failing test**

The existing spec addresses controls by `data-testid`
(`simple-template-<id>`, `simple-mode-<mode>`, `simple-name`, `simple-save`).
Follow that convention rather than introducing label queries.

**First fix the existing assertions.** The file currently asserts
`simple-template-zip` and `simple-mode-zip` exist; those ids are gone. Rename
them to `simple-template-backup` / `simple-mode-backup` — the test failure
this causes is the point of the rename, not an accident to work around.

Then append:

```tsx
describe('Sicherung mode fields', () => {
  async function pickBackupMode(user: UserEvent) {
    await user.click(screen.getByTestId('simple-template-backup'));
  }

  it('hides the backup fields in copy mode', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await user.click(screen.getByTestId('simple-template-copy-change'));
    expect(screen.queryByTestId('simple-name-template')).not.toBeInTheDocument();
  });

  it('shows format, template and keep count in Sicherung mode', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    expect(screen.getByTestId('simple-backup-format')).toBeInTheDocument();
    expect(screen.getByTestId('simple-name-template')).toBeInTheDocument();
    expect(screen.getByTestId('simple-keep-count')).toBeInTheDocument();
  });

  it('shows a live preview of the next artifact path', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    await user.type(screen.getByTestId('simple-name'), 'meinesicherung');
    await user.clear(screen.getByTestId('simple-name-template'));
    await user.type(screen.getByTestId('simple-name-template'), 'meinesicherung_%YYYY%MM%DD');
    expect(screen.getByTestId('backup-preview')).toHaveTextContent(/meinesicherung_\d{8}\.7z/);
  });

  it('drops the extension from the preview when unpacked is chosen', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    await user.selectOptions(screen.getByTestId('simple-backup-format'), 'unpacked');
    expect(screen.getByTestId('backup-preview')).not.toHaveTextContent('.7z');
  });

  it('reports an invalid name template inline instead of saving', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    await user.clear(screen.getByTestId('simple-name-template'));
    await user.type(screen.getByTestId('simple-name-template'), 'a:b');
    await user.click(screen.getByTestId('simple-save'));
    expect(screen.getByTestId('simple-error-nameTemplate')).toBeInTheDocument();
  });

  it('pre-fills the template from the job name until the user edits it', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    await user.type(screen.getByTestId('simple-name'), 'meinesicherung');
    expect(screen.getByTestId('simple-name-template')).toHaveValue('meinesicherung_%YYYY%MM%DD');

    await user.clear(screen.getByTestId('simple-name-template'));
    await user.type(screen.getByTestId('simple-name-template'), 'eigenes');
    await user.type(screen.getByTestId('simple-name'), '2');
    // The user took over: renaming the job must not clobber their template.
    expect(screen.getByTestId('simple-name-template')).toHaveValue('eigenes');
  });

  it('gives every new control an accessible name', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    for (const id of ['simple-backup-format', 'simple-name-template', 'simple-keep-count']) {
      expect(screen.getByTestId(id)).toHaveAccessibleName();
    }
  });
});
```

`renderBuilder` is whatever render helper the file already uses; keep its name.
Every control in Step 3 therefore needs both a `data-testid` **and** a real
`<label htmlFor>` — the accessible-name assertion is what keeps the two from
drifting apart.

- [ ] **Step 2: Run it and watch it fail**

Run: `npx vitest run packages/app/src/renderer/pages/SimpleJobBuilderPage.spec.tsx`
Expected: FAIL — the fields do not exist.

- [ ] **Step 3: Add the fields and the preview**

In `SimpleJobBuilderPage.tsx`, replace the mode constants:

```tsx
const MODES: SimpleMode[] = ['copy', 'mirror', 'two-way', 'backup'];
const MODE_LABEL: Record<SimpleMode, string> = {
  copy: 'simpleJob.modeCopy',
  mirror: 'simpleJob.modeMirror',
  'two-way': 'simpleJob.modeTwoWay',
  backup: 'simpleJob.modeBackup',
};
const MODE_HINT: Record<SimpleMode, string> = {
  copy: 'simpleJob.modeCopyHint',
  mirror: 'simpleJob.modeMirrorHint',
  'two-way': 'simpleJob.modeTwoWayHint',
  backup: 'simpleJob.modeBackupHint',
};

/**
 * One select, four entries, mapping to the two config fields `packed` and
 * `format`. The user makes ONE decision — "how should this be stored?" —
 * instead of a checkbox plus a dropdown that can contradict each other.
 */
const FORMAT_CHOICES = [
  { value: '7z', labelKey: 'simpleJob.format7z', packed: true, format: '7z' as const },
  { value: 'zip', labelKey: 'simpleJob.formatZip', packed: true, format: 'zip' as const },
  { value: 'targz', labelKey: 'simpleJob.formatTarGz', packed: true, format: 'tar.gz' as const },
  { value: 'unpacked', labelKey: 'simpleJob.formatUnpacked', packed: false, format: '7z' as const },
];
```

Add the fields, rendered only for the backup mode:

```tsx
{
  form.mode === 'backup' && (
    <fieldset className="simple-job__backup">
      <legend>{t('simpleJob.backupSectionTitle')}</legend>

      <label htmlFor="backup-format">{t('simpleJob.fieldFormat')}</label>
      <select
        id="backup-format"
        data-testid="simple-backup-format"
        value={form.packed ? form.packFormat.replace('.', '') : 'unpacked'}
        onChange={(e) => {
          const choice = FORMAT_CHOICES.find((c) => c.value === e.target.value);
          if (choice) update({ packed: choice.packed, packFormat: choice.format });
        }}
      >
        {FORMAT_CHOICES.map((c) => (
          <option key={c.value} value={c.value}>
            {t(c.labelKey)}
          </option>
        ))}
      </select>

      <label htmlFor="backup-template">{t('simpleJob.fieldNameTemplate')}</label>
      <input
        id="backup-template"
        data-testid="simple-name-template"
        type="text"
        value={form.nameTemplate}
        placeholder="sicherung_%YYYY%MM%DD"
        aria-describedby="backup-template-hint"
        onChange={(e) => update({ nameTemplate: e.target.value, templateTouched: true })}
      />
      <p id="backup-template-hint" className="field-hint">
        {t('simpleJob.nameTemplateHint')}
      </p>
      {errors.nameTemplate && (
        <p role="alert" data-testid="simple-error-nameTemplate">
          {t(errors.nameTemplate)}
        </p>
      )}

      <label htmlFor="backup-keep">{t('simpleJob.fieldKeepCount')}</label>
      <input
        id="backup-keep"
        data-testid="simple-keep-count"
        type="number"
        min={0}
        max={999}
        value={form.keepCount}
        aria-describedby="backup-keep-hint"
        onChange={(e) => update({ keepCount: Number(e.target.value) })}
      />
      <p id="backup-keep-hint" className="field-hint">
        {t('simpleJob.keepCountHint')}
      </p>
      {errors.keepCount && (
        <p role="alert" data-testid="simple-error-keepCount">
          {t(errors.keepCount)}
        </p>
      )}

      <p className="simple-job__preview" data-testid="backup-preview">
        {t('simpleJob.previewNext', { path: previewBackupPath(form, new Date()) })}
        {form.keepCount > 0 && ` · ${t('simpleJob.previewKeep', { count: form.keepCount })}`}
      </p>
    </fieldset>
  );
}
```

Pre-fill the template from the job name until the user edits it themselves:

```tsx
useEffect(() => {
  if (form.mode !== 'backup' || templateTouched) return;
  const base = form.name.trim();
  setForm((f) => ({ ...f, nameTemplate: base ? `${base}_%YYYY%MM%DD` : '' }));
}, [form.name, form.mode, templateTouched]);
```

`templateTouched` is component state, not part of `SimpleJobForm` — it never needs to be persisted.

- [ ] **Step 4: Add the locale keys**

`packages/app/src/renderer/i18n/locales/de.json` — under `simpleJob`, replacing `modeZip` / `modeZipHint` / `zipDestIntro` and the `tpl.zip*` keys:

```json
"modeBackup": "sichern",
"modeBackupHint": "Alle Ordner in eine datierte Sicherung schreiben und alte Sicherungen aufräumen",
"backupSectionTitle": "Sicherung",
"fieldFormat": "Format",
"fieldNameTemplate": "Namensmuster",
"fieldKeepCount": "Anzahl behalten",
"format7z": "7-Zip (.7z)",
"formatZip": "ZIP (.zip)",
"formatTarGz": "tar.gz",
"formatUnpacked": "Ungepackt (Ordner)",
"nameTemplateHint": "Platzhalter: %YYYY Jahr, %MM Monat, %DD Tag, %HH Stunde, %mm Minute, %ss Sekunde",
"keepCountHint": "0 bedeutet: alle Sicherungen aufheben",
"previewNext": "Nächste Sicherung: {{path}}",
"previewKeep": "danach werden {{count}} behalten",
"backupDestIntro": "Die Sicherung landet in diesem Ordner:",
"tpl.backup": "Sicherung",
"tpl.backupDesc": "Ordner regelmäßig gepackt sichern und nur die letzten N behalten",
"error.nameTemplate": "Bitte ein Namensmuster angeben",
"error.nameTemplateInvalid": "Das Namensmuster enthält ein Zeichen, das in Dateinamen nicht erlaubt ist",
"error.keepCount": "Bitte eine Zahl zwischen 0 und 999 angeben",
"error.destInsideSource": "Das Ziel darf nicht in einem der Quellordner liegen — sonst sichert der nächste Lauf die vorherige Sicherung mit"
```

Under `pipeline.nodes` and `pipeline.config`:

```json
"backupAction": "Sicherung",
"backupActionDesc": "Datierte Sicherung anlegen (gepackt oder als Ordner)",
"retentionAction": "Aufräumen",
"retentionActionDesc": "Alte Sicherungen entfernen, die neuesten N behalten"
```

```json
"destDir": "Zielordner",
"nameTemplate": "Namensmuster",
"packed": "Gepackt",
"keepCount": "Anzahl behalten"
```

Mirror all of these into `en.json`, `it.json`, `fr.json`, `es.json`.

- [ ] **Step 5: Verify locale parity**

Run: `npx vitest run packages/app/src/renderer/i18n`
Expected: PASS — the locale smoke test asserts every locale has the same key set. If it reports missing keys, add them; do not delete keys from German to make it pass.

- [ ] **Step 6: Run the page test**

Run: `npx vitest run packages/app/src/renderer/pages/SimpleJobBuilderPage.spec.tsx`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
npm run ci:local:fast
git add packages/app/src/renderer/pages/SimpleJobBuilderPage.tsx \
        packages/app/src/renderer/pages/SimpleJobBuilderPage.spec.tsx \
        packages/app/src/renderer/i18n/locales/
git commit -m "feat(ui): add the Sicherung mode fields and live path preview"
```

---

## Task 10: Bundle the 7-Zip binary

**Files:**

- Create: `packages/app/scripts/fetch-7zip.mjs`
- Modify: `packages/app/electron-builder.yml` (new `extraResources` key; there is none today)
- Modify: `packages/app/package.json` (hook `fetch-7zip` into the existing `predist`)
- Create: `packages/app/resources/7zip/.gitignore`

**Interfaces:**

- Consumes: nothing.
- Produces: `packages/app/resources/7zip/win/7za.exe` at build time; `findSevenZip()` (Task 4) picks it up from `process.resourcesPath` in the packaged app.

- [ ] **Step 1: Write the fetch script**

Create `packages/app/scripts/fetch-7zip.mjs`:

```js
// ---------------------------------------------------------------------------
// SyncVault — fetch the 7-Zip standalone console binary before packaging
// ---------------------------------------------------------------------------
// The binary is NOT checked into git. It is downloaded here and verified
// against a pinned SHA-256; a mismatch fails the build rather than shipping an
// unverified executable to users.
//
// Linux/macOS builds ship no binary — findSevenZip() falls back to `7z` on
// PATH (package `p7zip-full`). A 7z job without it fails loudly; ZIP and
// tar.gz keep working with no external tool.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(HERE, '..', 'resources', '7zip', 'win');
const OUT_FILE = path.join(OUT_DIR, '7za.exe');

// 7-Zip 24.09 standalone console (LGPL). Pin BOTH the URL and the digest.
const URL = 'https://www.7-zip.org/a/7z2409-extra.7z';
const SHA256 = 'REPLACE_WITH_VERIFIED_DIGEST';

async function main() {
  if (process.env.SKIP_7ZIP_FETCH === '1') {
    console.log('[fetch-7zip] skipped via SKIP_7ZIP_FETCH=1');
    return;
  }
  if (fs.existsSync(OUT_FILE)) {
    const digest = createHash('sha256')
      .update(await fsp.readFile(OUT_FILE))
      .digest('hex');
    console.log(`[fetch-7zip] already present (sha256 ${digest.slice(0, 12)}…)`);
    return;
  }

  console.log(`[fetch-7zip] downloading ${URL}`);
  const response = await fetch(URL, { redirect: 'error' });
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());

  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== SHA256) {
    throw new Error(`sha256 mismatch: expected ${SHA256}, got ${digest}`);
  }

  await fsp.mkdir(OUT_DIR, { recursive: true });
  // The archive holds 7za.exe; extract it with the host 7-Zip.
  const { execFileSync } = await import('node:child_process');
  const tmpArchive = path.join(OUT_DIR, 'extra.7z');
  await fsp.writeFile(tmpArchive, bytes);
  execFileSync('7z', ['e', '-y', `-o${OUT_DIR}`, tmpArchive, '7za.exe'], { stdio: 'inherit' });
  await fsp.rm(tmpArchive, { force: true });

  console.log(`[fetch-7zip] wrote ${OUT_FILE}`);
}

main().catch((err) => {
  console.error('[fetch-7zip]', err.message);
  process.exit(1);
});
```

**Before running it:** replace `REPLACE_WITH_VERIFIED_DIGEST` with the real digest. Get it by downloading the file once and running `sha256sum 7z2409-extra.7z`, then cross-check the value against 7-zip.org's published checksum page. Leaving the placeholder in place makes the build fail loudly, which is the intended behaviour — a build that ships an unverified binary is worse than a build that stops.

- [ ] **Step 2: Ignore the downloaded binary**

Create `packages/app/resources/7zip/.gitignore`:

```gitignore
# Downloaded at build time by scripts/fetch-7zip.mjs, never committed.
*
!.gitignore
```

- [ ] **Step 3: Add `extraResources` to electron-builder**

In `packages/app/electron-builder.yml`, after the `files:` block:

```yaml
# 7-Zip standalone console, fetched by scripts/fetch-7zip.mjs (see the
# Sicherung design spec §7). Windows only — other platforms fall back to
# `7z` on PATH.
extraResources:
  - from: resources/7zip/win/
    to: .
    filter: ['**/*']
```

- [ ] **Step 4: Hook it into the build**

In `packages/app/package.json`, extend the existing `predist` script so the fetch runs before packaging (keep whatever it already does and append):

```json
"predist": "<existing commands> && node scripts/fetch-7zip.mjs"
```

- [ ] **Step 5: Verify the fetch and the bundle budget**

Run: `node packages/app/scripts/fetch-7zip.mjs && ls -la packages/app/resources/7zip/win/`
Expected: `7za.exe` present, roughly 1.2 MB.

Run: `npm run check:bundle-size`
Expected: PASS — the gzip budgets cover renderer bundles, not resources, so this must be unchanged.

- [ ] **Step 6: Record the licence**

Add 7-Zip to the project's third-party licence list (LGPL; the `.7z` compression itself is public domain), and place the upstream `License.txt` next to the binary in `resources/7zip/`.

- [ ] **Step 7: Commit**

```bash
git add packages/app/scripts/fetch-7zip.mjs \
        packages/app/resources/7zip/.gitignore \
        packages/app/electron-builder.yml \
        packages/app/package.json
git commit -m "build(app): bundle the 7-Zip standalone console for Windows"
```

---

## Task 11: Backup history — route and list

**Files:**

- Modify: `packages/service/src/routes/workflow-routes.ts`
- Test: `packages/service/src/routes/workflow-routes.spec.ts`
- Create: `packages/app/src/renderer/components/BackupHistoryList.tsx`
- Test: `packages/app/src/renderer/components/BackupHistoryList.spec.tsx`
- Modify: `packages/app/src/renderer/i18n/locales/*.json`

**Interfaces:**

- Consumes: `BackupArtifactRepository` (Task 2), `parsePaginationQuery` from `../pagination.js`.
- Produces: `GET /api/workflows/:id/backups` → `{ data: Array<BackupArtifact & { exists: boolean }> }`; React component `BackupHistoryList({ workflowId, keepCount })`.

- [ ] **Step 1: Write the failing route test**

Append to `packages/service/src/routes/workflow-routes.spec.ts`:

```ts
describe('GET /workflows/:id/backups', () => {
  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/workflows/wf1/backups' });
    expect(res.statusCode).toBe(401);
  });

  it('returns the ledger rows newest first', async () => {
    app.repos.backupArtifacts.insert({
      id: 'a',
      workflowId: 'wf1',
      runId: 'r1',
      path: path.join(tmp, 'old.7z'),
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: tmp,
      size: 10,
      createdAt: 100,
    });
    app.repos.backupArtifacts.insert({
      id: 'b',
      workflowId: 'wf1',
      runId: 'r2',
      path: path.join(tmp, 'new.7z'),
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: tmp,
      size: 20,
      createdAt: 200,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflows/wf1/backups',
      headers: authHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.map((a: { id: string }) => a.id)).toEqual(['b', 'a']);
  });

  it('marks a manually deleted backup as gone instead of hiding it', async () => {
    const present = path.join(tmp, 'here.7z');
    fs.writeFileSync(present, 'x');
    app.repos.backupArtifacts.insert({
      id: 'here',
      workflowId: 'wf1',
      runId: 'r',
      path: present,
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: tmp,
      size: 1,
      createdAt: 200,
    });
    app.repos.backupArtifacts.insert({
      id: 'gone',
      workflowId: 'wf1',
      runId: 'r',
      path: path.join(tmp, 'gone.7z'),
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: tmp,
      size: 1,
      createdAt: 100,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflows/wf1/backups',
      headers: authHeaders,
    });
    const byId = Object.fromEntries(
      res.json().data.map((a: { id: string; exists: boolean }) => [a.id, a.exists]),
    );
    expect(byId).toEqual({ here: true, gone: false });
  });

  it('clamps the limit to MAX_PAGE_LIMIT', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/workflows/wf1/backups?limit=99999',
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.length).toBeLessThanOrEqual(MAX_PAGE_LIMIT);
  });

  it('rejects a negative offset with 400', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/workflows/wf1/backups?offset=-1',
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(400);
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npx vitest run packages/service/src/routes/workflow-routes.spec.ts`
Expected: FAIL — 404, the route does not exist.

- [ ] **Step 3: Add the route**

In `packages/service/src/routes/workflow-routes.ts`, after `GET /workflows/:id`:

```ts
// ── GET /workflows/:id/backups ──────────────────────────────────────────
// The backup history. Workflow runs write no `runs` row, so the ledger is
// where "which backups do I have?" gets answered — see the Sicherung design
// spec §12. `exists` is resolved per request so a backup someone deleted by
// hand shows as gone instead of as a phantom entry.
app.get('/workflows/:id/backups', async (request: FastifyRequest, reply: FastifyReply) => {
  const { id } = request.params as IdParams;
  const page = parsePaginationQuery(request.query as PaginationQuery, 50);
  if (!page.ok) {
    return reply.status(400).send({ error: INVALID_PAGINATION_MESSAGE });
  }

  const rows = app.repos.backupArtifacts.listByWorkflow(id, page.limit, page.offset);
  const data = rows.map((a) => ({ ...a, exists: fs.existsSync(a.path) }));
  return reply.send({ data });
});
```

with `fs`, `parsePaginationQuery`, `PaginationQuery` and `INVALID_PAGINATION_MESSAGE` imported at the top.

- [ ] **Step 4: Run the route test**

Run: `npm run test:service`
Expected: PASS.

- [ ] **Step 5: Write the failing component test**

Create `packages/app/src/renderer/components/BackupHistoryList.spec.tsx`:

```tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { BackupHistoryList } from './BackupHistoryList.js';

const rows = [
  {
    id: 'c',
    path: 'd:\\s\\sich_20260905.7z',
    kind: 'archive',
    size: 3000,
    createdAt: 300,
    exists: true,
  },
  {
    id: 'b',
    path: 'd:\\s\\sich_20260904.7z',
    kind: 'archive',
    size: 2000,
    createdAt: 200,
    exists: true,
  },
  {
    id: 'a',
    path: 'd:\\s\\sich_20260903.7z',
    kind: 'archive',
    size: 1000,
    createdAt: 100,
    exists: false,
  },
];

function mockApi(data: unknown[] = rows) {
  return { listBackups: vi.fn().mockResolvedValue(data) };
}

describe('BackupHistoryList', () => {
  it('lists the backups newest first', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={2} api={mockApi()} />);
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(4)); // header + 3
    expect(screen.getAllByRole('row')[1]).toHaveTextContent('sich_20260905.7z');
  });

  it('marks a backup that is no longer on disk', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={2} api={mockApi()} />);
    await screen.findByText(/sich_20260903\.7z/);
    expect(screen.getByTestId('row-a')).toHaveTextContent(/nicht mehr vorhanden/i);
  });

  it('marks the entries the next run will prune', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={2} api={mockApi()} />);
    await screen.findByTestId('row-a');
    expect(screen.getByTestId('row-a')).toHaveTextContent(/beim nächsten Lauf entfernt/i);
    expect(screen.getByTestId('row-c')).not.toHaveTextContent(/beim nächsten Lauf entfernt/i);
  });

  it('marks nothing for pruning when keepCount is 0', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={0} api={mockApi()} />);
    await screen.findByTestId('row-a');
    expect(screen.queryByText(/beim nächsten Lauf entfernt/i)).not.toBeInTheDocument();
  });

  it('shows an empty state before the first run', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={3} api={mockApi([])} />);
    expect(await screen.findByText(/noch keine Sicherung/i)).toBeInTheDocument();
  });
});
```

- [ ] **Step 6: Run it and watch it fail**

Run: `npx vitest run packages/app/src/renderer/components/BackupHistoryList.spec.tsx`
Expected: FAIL — the module does not exist.

- [ ] **Step 7: Write the component**

Create `packages/app/src/renderer/components/BackupHistoryList.tsx`:

```tsx
// ---------------------------------------------------------------------------
// SyncVault — Backup history ("Letzte Sicherungen")
// ---------------------------------------------------------------------------
// Workflow runs write no `runs` row, so the Dashboard's run history never
// shows a Sicherung. This list answers the question that actually matters —
// "which backups do I have, and which one goes next?" — from the ledger.
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

export interface BackupHistoryEntry {
  id: string;
  path: string;
  kind: 'archive' | 'directory';
  size: number;
  createdAt: number;
  exists: boolean;
}

export interface BackupHistoryApi {
  listBackups: (workflowId: string) => Promise<BackupHistoryEntry[]>;
}

export interface BackupHistoryListProps {
  workflowId: string;
  /** 0 = unlimited; nothing is marked for pruning. */
  keepCount: number;
  api: BackupHistoryApi;
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function BackupHistoryList({
  workflowId,
  keepCount,
  api,
}: BackupHistoryListProps): React.JSX.Element {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<BackupHistoryEntry[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .listBackups(workflowId)
      .then((rows) => {
        if (!cancelled) setEntries(rows);
      })
      .catch(() => {
        if (!cancelled) setEntries([]);
      });
    return () => {
      cancelled = true;
    };
  }, [api, workflowId]);

  if (entries === null) return <p>{t('backupHistory.loading')}</p>;
  if (entries.length === 0) return <p>{t('backupHistory.empty')}</p>;

  return (
    <table className="backup-history">
      <caption>{t('backupHistory.title')}</caption>
      <thead>
        <tr>
          <th scope="col">{t('backupHistory.colWhen')}</th>
          <th scope="col">{t('backupHistory.colName')}</th>
          <th scope="col">{t('backupHistory.colSize')}</th>
          <th scope="col">{t('backupHistory.colState')}</th>
        </tr>
      </thead>
      <tbody>
        {entries.map((entry, index) => {
          const willPrune = keepCount > 0 && index >= keepCount;
          return (
            <tr key={entry.id} data-testid={`row-${entry.id}`}>
              <td>{new Date(entry.createdAt).toLocaleString()}</td>
              <td>{basename(entry.path)}</td>
              <td>{formatSize(entry.size)}</td>
              <td>
                {/* Status is icon + text, never colour alone (A11y rule). */}
                {!entry.exists && <span>⚠ {t('backupHistory.missing')}</span>}
                {entry.exists && willPrune && <span>🕓 {t('backupHistory.willPrune')}</span>}
                {entry.exists && !willPrune && <span>✔ {t('backupHistory.present')}</span>}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
```

- [ ] **Step 8: Add the locale keys**

In all five locale files:

```json
"backupHistory": {
  "title": "Letzte Sicherungen",
  "loading": "Wird geladen …",
  "empty": "Noch keine Sicherung vorhanden — der erste Lauf legt eine an.",
  "colWhen": "Zeitpunkt",
  "colName": "Dateiname",
  "colSize": "Größe",
  "colState": "Zustand",
  "present": "vorhanden",
  "missing": "nicht mehr vorhanden",
  "willPrune": "wird beim nächsten Lauf entfernt"
}
```

- [ ] **Step 9: Wire it into the job detail and run the tests**

Render `<BackupHistoryList>` in the job-detail view for jobs whose mode reads back as `backup`, passing `keepCount` from the retention step and an `api` object that calls `GET /api/workflows/:id/backups` through the existing `useServiceApi` hook (add a `listBackups` method there following the hook's current conventions).

Run: `npm run test:app`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
npm run ci:local:fast
git add packages/service/src/routes/workflow-routes.ts \
        packages/service/src/routes/workflow-routes.spec.ts \
        packages/app/src/renderer/components/BackupHistoryList.tsx \
        packages/app/src/renderer/components/BackupHistoryList.spec.tsx \
        packages/app/src/renderer/hooks/useServiceApi.ts \
        packages/app/src/renderer/i18n/locales/
git commit -m "feat(backup): surface the backup history from the artifact ledger"
```

---

## Task 12: Real-sync e2e and documentation

Non-negotiable per the stability rules: every new sync-engine branch gets a Playwright test that runs the job through the UI and asserts against the destination filesystem.

**Files:**

- Create: `packages/app/e2e/tests/17-backup-action.spec.ts`
- Modify: `CLAUDE.md`, `docs/patterns.md`, `planung/status-and-backlog.md`

**Interfaces:**

- Consumes: `packages/app/e2e/helpers/real-sync-helper.ts`.
- Produces: nothing.

- [ ] **Step 1: Preflight — can a workflow be started from the UI at all?**

`real-sync-helper.ts` exports `makeRealSyncDirs`, `launchRealApp`,
`writeFileRel`, `readRel`, `collectRelativePaths`, `setAllowedRootsViaApi`,
`createJobViaApi`, `clickStartInUi(page, jobId)`, `waitForDest` and
`cleanupRealSync`. All of it is **job**-shaped; a Sicherung is a **workflow**.

Before writing the spec, check whether the Jobs page lists workflows with a
start control:

```bash
grep -rn "workflow" packages/app/src/renderer/pages/JobsPage.tsx | head -20
```

If workflows are not startable from the Jobs page, that is a gap this feature
must close, not route around: a Sicherung the user cannot start by hand fails
the "easy to use" bar and leaves the e2e suite testing a path real users never
take. Add the start control in that case, with a `data-testid` of
`workflow-start-<id>` mirroring `job-start-<id>`.

- [ ] **Step 2: Extend the helper with the workflow equivalents**

Add to `packages/app/e2e/helpers/real-sync-helper.ts`, following the shape of
the existing `createJobViaApi`:

```ts
export interface CreateBackupWorkflowOptions {
  name: string;
  sources: string[];
  destDir: string;
  /** 'unpacked' maps to packed:false; the others to packed:true. */
  format: '7z' | 'zip' | 'tar.gz' | 'unpacked';
  nameTemplate: string;
  keepCount: number;
}

/** POST a Sicherung workflow through the renderer's own fetch. */
export async function createBackupWorkflowViaApi(
  page: Page,
  opts: CreateBackupWorkflowOptions,
): Promise<string> {
  await setAllowedRootsViaApi(page, [...opts.sources, opts.destDir]);

  const steps: Array<Record<string, unknown>> = opts.sources.map((p, i) => ({
    id: `source-${i + 1}`,
    type: 'source',
    config: { type: 'local', path: p },
    retryCount: 0,
    retryDelayMs: 5000,
  }));
  steps.push({
    id: 'backup-1',
    type: 'backup',
    config: {
      destDir: opts.destDir,
      nameTemplate: opts.nameTemplate,
      packed: opts.format !== 'unpacked',
      format: opts.format === 'unpacked' ? '7z' : opts.format,
    },
    retryCount: 0,
    retryDelayMs: 5000,
  });
  steps.push({
    id: 'retention-1',
    type: 'retention',
    config: { destDir: opts.destDir, keepCount: opts.keepCount },
    retryCount: 0,
    retryDelayMs: 5000,
  });

  const edges = [
    ...opts.sources.map((_p, i) => ({
      id: `e-s${i + 1}`,
      from: `source-${i + 1}`,
      to: 'backup-1',
      condition: 'always',
    })),
    { id: 'e-backup', from: 'backup-1', to: 'retention-1', condition: 'on-success' },
  ];

  return page.evaluate(
    async (payload) => {
      const token = await window.syncvault.service.getAuthToken();
      // `localhost`, never 127.0.0.1 — the renderer CSP connect-src lists only
      // http://localhost:7432.
      const res = await fetch('http://localhost:7432/api/workflows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      return json.data.id as string;
    },
    {
      name: opts.name,
      description: '',
      steps,
      edges,
      triggers: [{ type: 'manual' }],
      enabled: true,
    },
  );
}

/** Click the UI start control of a workflow, mirroring `clickStartInUi`. */
export async function clickStartWorkflowInUi(page: Page, workflowId: string): Promise<void> {
  await page.keyboard.press('Control+2');
  await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
  const startBtn = page.getByTestId(`workflow-start-${workflowId}`);
  await startBtn.waitFor({ timeout: 15_000 });
  await startBtn.click();
}

/** List a 7z/zip archive's entry names via the same binary the app uses. */
export function listArchiveEntries(archivePath: string): string[] {
  const binary = process.env['SYNCVAULT_SEVENZIP_PATH'] ?? '7z';
  const out = execFileSync(binary, ['l', '-ba', '-slt', archivePath], { encoding: 'utf8' });
  return out
    .split(/\r?\n/)
    .filter((line) => line.startsWith('Path = '))
    .map((line) => line.slice('Path = '.length));
}
```

- [ ] **Step 3: Write the e2e spec**

Create `packages/app/e2e/tests/17-backup-action.spec.ts`:

```ts
// ---------------------------------------------------------------------------
// SyncVault E2E — Sicherung (backup action)
// ---------------------------------------------------------------------------
// Asserts against the DESTINATION FILESYSTEM, never against a status code.
// The ENGINE-B1 post-mortem is why: a sync path that is only unit-tested can
// report success while copying nothing. The retention cases matter twice over
// — this is the only place that proves the delete guards hold against a real
// directory containing files SyncVault did not create.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRealSyncDirs,
  launchRealApp,
  writeFileRel,
  cleanupRealSync,
  createBackupWorkflowViaApi,
  clickStartWorkflowInUi,
  listArchiveEntries,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

let dirs: RealSyncDirs;
let app: ElectronApplication;
let page: Page;
let srcA: string;
let srcB: string;

function stampToday(): string {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

/** Poll the destination until `predicate` holds or the deadline passes. */
async function waitForDestEntries(
  destDir: string,
  predicate: (names: string[]) => boolean,
  timeoutMs = 30_000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let names: string[] = [];
  while (Date.now() < deadline) {
    names = fs.readdirSync(destDir);
    if (predicate(names)) return names;
    await new Promise((r) => setTimeout(r, 250));
  }
  return names;
}

test.beforeEach(async () => {
  dirs = makeRealSyncDirs('sv-backup');
  srcA = path.join(dirs.root, 'a');
  srcB = path.join(dirs.root, 'b');
  fs.mkdirSync(srcA, { recursive: true });
  fs.mkdirSync(srcB, { recursive: true });
  ({ app, page } = await launchRealApp(dirs.userDataDir));
});

test.afterEach(async () => {
  await app.close();
  await cleanupRealSync(dirs);
});

test('packs both sources into one dated .7z keeping the folder level', async () => {
  writeFileRel(srcA, path.join('sub', 'one.txt'), 'one');
  writeFileRel(srcB, 'two.txt', 'two');

  const id = await createBackupWorkflowViaApi(page, {
    name: 'meinesicherung',
    sources: [srcA, srcB],
    destDir: dirs.destDir,
    format: '7z',
    nameTemplate: 'meinesicherung_%YYYY%MM%DD',
    keepCount: 3,
  });
  await clickStartWorkflowInUi(page, id);

  const expected = `meinesicherung_${stampToday()}.7z`;
  const names = await waitForDestEntries(dirs.destDir, (n) => n.includes(expected));
  expect(names).toContain(expected);

  const entries = listArchiveEntries(path.join(dirs.destDir, expected));
  expect(entries).toContain('a/sub/one.txt');
  expect(entries).toContain('b/two.txt');
});

test('unpacked run produces <dest>/<name>/<source>/...', async () => {
  writeFileRel(srcA, 'one.txt', 'one');
  writeFileRel(srcB, 'two.txt', 'two');

  const id = await createBackupWorkflowViaApi(page, {
    name: 'meinesicherung',
    sources: [srcA, srcB],
    destDir: dirs.destDir,
    format: 'unpacked',
    nameTemplate: 'meinesicherung_%YYYY%MM%DD',
    keepCount: 3,
  });
  await clickStartWorkflowInUi(page, id);

  const runDir = `meinesicherung_${stampToday()}`;
  await waitForDestEntries(dirs.destDir, (n) => n.includes(runDir));

  expect(fs.readFileSync(path.join(dirs.destDir, runDir, 'a', 'one.txt'), 'utf8')).toBe('one');
  expect(fs.readFileSync(path.join(dirs.destDir, runDir, 'b', 'two.txt'), 'utf8')).toBe('two');
});

test('keeps exactly three backups and removes the oldest', async () => {
  writeFileRel(srcA, 'f.txt', 'x');

  const id = await createBackupWorkflowViaApi(page, {
    name: 'meinesicherung',
    sources: [srcA],
    destDir: dirs.destDir,
    format: 'zip',
    // Seconds in the template so four runs produce four distinct names.
    nameTemplate: 'meinesicherung_%YYYY%MM%DD_%HH%mm%ss',
    keepCount: 3,
  });

  let first = '';
  for (let i = 0; i < 4; i++) {
    const before = fs.readdirSync(dirs.destDir).length;
    await clickStartWorkflowInUi(page, id);
    const after = await waitForDestEntries(dirs.destDir, (n) => n.length !== before);
    if (i === 0) first = after[0] ?? '';
    // One second apart, so the %ss token differs between runs.
    await new Promise((r) => setTimeout(r, 1100));
  }

  const archives = await waitForDestEntries(dirs.destDir, (n) => n.length === 3);
  expect(archives).toHaveLength(3);
  expect(archives).not.toContain(first);
});

test('never touches a stranger file in the destination', async () => {
  writeFileRel(srcA, 'f.txt', 'x');
  // One unrelated name, one that deliberately shares the job's prefix.
  fs.writeFileSync(path.join(dirs.destDir, 'urlaubsfotos.7z'), 'holiday');
  fs.writeFileSync(path.join(dirs.destDir, 'meinesicherung_fremd.zip'), 'not ours');

  const id = await createBackupWorkflowViaApi(page, {
    name: 'meinesicherung',
    sources: [srcA],
    destDir: dirs.destDir,
    format: 'zip',
    nameTemplate: 'meinesicherung_%YYYY%MM%DD_%HH%mm%ss',
    keepCount: 1,
  });

  for (let i = 0; i < 4; i++) {
    await clickStartWorkflowInUi(page, id);
    await new Promise((r) => setTimeout(r, 1100));
  }

  expect(fs.readFileSync(path.join(dirs.destDir, 'urlaubsfotos.7z'), 'utf8')).toBe('holiday');
  expect(fs.readFileSync(path.join(dirs.destDir, 'meinesicherung_fremd.zip'), 'utf8')).toBe(
    'not ours',
  );
});

test('a second run on the same day gets _2 and leaves the first intact', async () => {
  writeFileRel(srcA, 'f.txt', 'x');

  const id = await createBackupWorkflowViaApi(page, {
    name: 'meinesicherung',
    sources: [srcA],
    destDir: dirs.destDir,
    format: 'zip',
    nameTemplate: 'meinesicherung_%YYYY%MM%DD',
    keepCount: 0,
  });

  await clickStartWorkflowInUi(page, id);
  const afterFirst = await waitForDestEntries(dirs.destDir, (n) => n.length === 1);
  const firstName = afterFirst[0]!;
  const firstSize = fs.statSync(path.join(dirs.destDir, firstName)).size;

  await clickStartWorkflowInUi(page, id);
  const afterSecond = await waitForDestEntries(dirs.destDir, (n) => n.length === 2);

  expect(afterSecond).toHaveLength(2);
  expect(afterSecond.some((f) => f.includes('_2'))).toBe(true);
  expect(fs.statSync(path.join(dirs.destDir, firstName)).size).toBe(firstSize);
});

test('a failed run deletes nothing', async () => {
  writeFileRel(srcA, 'f.txt', 'x');

  const id = await createBackupWorkflowViaApi(page, {
    name: 'meinesicherung',
    sources: [srcA],
    destDir: dirs.destDir,
    format: 'zip',
    nameTemplate: 'meinesicherung_%YYYY%MM%DD_%HH%mm%ss',
    keepCount: 1,
  });

  await clickStartWorkflowInUi(page, id);
  await waitForDestEntries(dirs.destDir, (n) => n.length === 1);
  await new Promise((r) => setTimeout(r, 1100));
  const before = fs.readdirSync(dirs.destDir).sort();

  // Make the destination unwritable so the backup step fails. The retention
  // step hangs off an on-success edge and must therefore not run at all.
  fs.chmodSync(dirs.destDir, 0o500);
  try {
    await clickStartWorkflowInUi(page, id);
    await new Promise((r) => setTimeout(r, 3000));
  } finally {
    fs.chmodSync(dirs.destDir, 0o700);
  }

  expect(fs.readdirSync(dirs.destDir).sort()).toEqual(before);
});

test('the history list matches what is on disk', async () => {
  writeFileRel(srcA, 'f.txt', 'x');

  const id = await createBackupWorkflowViaApi(page, {
    name: 'meinesicherung',
    sources: [srcA],
    destDir: dirs.destDir,
    format: 'zip',
    nameTemplate: 'meinesicherung_%YYYY%MM%DD_%HH%mm%ss',
    keepCount: 3,
  });

  for (let i = 0; i < 4; i++) {
    await clickStartWorkflowInUi(page, id);
    await new Promise((r) => setTimeout(r, 1100));
  }
  const onDisk = await waitForDestEntries(dirs.destDir, (n) => n.length === 3);
  expect(onDisk).toHaveLength(3);

  const shown = await page.evaluate(async (workflowId) => {
    const token = await window.syncvault.service.getAuthToken();
    const res = await fetch(`http://localhost:7432/api/workflows/${workflowId}/backups`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const json = await res.json();
    return (json.data as Array<{ path: string; exists: boolean }>).map((a) => a.path);
  }, id);

  expect(shown).toHaveLength(3);
  for (const file of onDisk) {
    expect(shown.some((p) => p.endsWith(file))).toBe(true);
  }
});
```

Note on the `chmod` case: on Windows `chmodSync` does not restrict directory
writes, so that test needs a Windows-appropriate way to make the destination
fail — renaming the destination directory out from under the run works on both
platforms. Use whichever the suite's other platform-sensitive tests already
prefer, and gate with the same helper if one exists.

- [ ] **Step 4: Run the e2e suite**

Run: `cd packages/app && npm run e2e -- 17-backup-action.spec.ts`
Expected: all seven cases PASS. Debug a failure with `npm run e2e:debug`, never by weakening an assertion.

- [ ] **Step 5: Run the full local gate**

Run: `npm run ci:local`
Expected: every job green. This is the authoritative pre-merge gate — do not proceed past a red leg.

- [ ] **Step 6: Document the new stability rules**

Add to the "Stability hard rules" section of `CLAUDE.md`:

```markdown
- **Retention only ever deletes ledger-recorded artifacts.** The
  `retention` workflow step reads `backup_artifacts` and runs every
  candidate past the five guards in
  `core/src/workflow/operations/retention.ts` (row exists, path inside
  the recorded `dest_dir`, basename matches the recorded `name_prefix`,
  older than the newest `keepCount`, still present with the recorded
  kind). Never replace this with a filename glob: a glob deletes a
  stranger's file that happens to share the prefix. The ledger row is
  removed only AFTER the deletion succeeded. Without a
  `BackupArtifactRepository` the step deletes nothing and warns —
  deleting without bookkeeping is the one failure mode a backup tool
  must not have. Regression guards: `retention.spec.ts` (one test per
  guard) and `17-backup-action.spec.ts` ("never touches a stranger
  file").
- **`retention` must never fail its step.** `WorkflowExecutor.execute`
  computes success as `results.every(r => r.success)`, so a blocked
  deletion would report a _successful backup_ as a failed run. Guard
  violations and delete errors go out as `step:log` warnings/errors and
  the step still returns success.
- **No silent archive-format fallback.** `packFiles` rejects `'7z'`
  outright (`PACK_FORMAT_UNSUPPORTED`) and `createBackup` throws
  `SevenZipNotFoundError` when no binary is found. Before v0.9 a `.7z`
  request silently produced a ZIP. Never restore a fallback to "fix"
  a missing binary.
```

Add to `docs/patterns.md`, after the workflow-step checklist:

```markdown
## Adding a backup artifact kind

`backup` writes exactly one artifact and records it in `backup_artifacts`;
`retention` prunes from that ledger. A new artifact kind (say an encrypted
container) touches: the `kind` CHECK constraint in the V9 migration, the
narrowing in `rowToArtifact`, `extensionFor()` and the writer branch in
`backup.ts`, the `existsOnDisk` guard in the executor's `retention` case,
and a real-sync e2e case. Ship the migration and the writer together — a
`kind` the guard cannot stat is a row that never prunes.
```

Add the backlog entry to `planung/status-and-backlog.md`:

```markdown
- **Workflow run history.** `runs` has no `workflow_id` column, so
  workflow runs (including every Sicherung) leave no row and never
  appear in the Dashboard or `GET /api/runs`. v0.9 works around this
  with the ledger-backed backup history
  (`GET /api/workflows/:id/backups`), which cannot show _failed_ runs.
  A full fix is a table-rebuild migration in the V3/V4/V5 style plus
  `RunRepository`, `run-routes`, Dashboard and Logs changes.
```

- [ ] **Step 7: Commit**

```bash
git add packages/app/e2e/tests/17-backup-action.spec.ts \
        packages/app/e2e/helpers/real-sync-helper.ts \
        CLAUDE.md docs/patterns.md planung/status-and-backlog.md
git commit -m "test(backup): add Sicherung real-sync e2e and document the rules"
```

---

## Verification checklist

Before calling the feature done, every line below must be a command you ran with output you read:

- [ ] `npm run ci:local` — every job green (typecheck, lint, 2282+ vitest, build, bundle size, security, 58+ e2e).
- [ ] The scenario from the spec, end to end on Windows: two source folders, `d:\sicherung`, daily at 03:00, `.7z`, `meinesicherung_%YYYY%MM%DD`, keep 3. Four runs → three archives, oldest gone, folder levels intact inside the archive.
- [ ] An existing pre-v0.9 zip job still runs unchanged and opens in the builder as a Sicherung with unlimited retention.
- [ ] A stranger file in the destination survives ten runs.
- [ ] Removing `7za.exe` from the packaged resources makes a 7z job fail with an actionable message — and produces no `.zip` under a `.7z` name.
