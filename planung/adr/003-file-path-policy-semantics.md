# ADR-003: FilePathPolicy `undefined` / `[]` / `[...]` semantics

**Status:** Accepted
**Date:** 2026-04-10
**Deciders:** audit-v0.1.9 — SEC-C2 (Task 2.1) implementation review

## Context

`packages/core/src/models/file-path-policy.ts::resolveSafePath(p, options?)`
is the central validator for every user-supplied file path in the codebase.
It is enforced at:

- the Zod schema refine on `LocalLocationSchema.path` (structural only)
- `LocalFsAdapter` as defense-in-depth
- `SyncEngineService.executeSync()` / `executeSyncResume()` at runtime
- `WorkflowExecutor` on every `source`/`copy`/`move`/`delete`/`pack`/`destination` step
- `WorkflowStepSchema` path fields via `workflow-schemas.ts`

The validator has two jobs:

1. **Structural checks** (always applied): reject traversal sequences
   (`..`), UNC prefixes (`\\server\share`), Windows device prefixes
   (`\\?\`), null bytes, empty strings.
2. **Allowlist enforcement** (configurable): if the caller passes
   `{ allowedRoots: [...] }`, reject any path that does not resolve
   inside one of the listed roots.

The second job needs three states for the allowlist argument, and
their semantics have to be absolutely unambiguous because any mistake
here is a security-relevant bug. The question is:

- What should `resolveSafePath(p)` do when `allowedRoots` is `undefined`?
- What should `resolveSafePath(p, { allowedRoots: [] })` do?
- What should `resolveSafePath(p, { allowedRoots: ['C:\\Users\\alice'] })`
  do?

## Options considered

### Option A: `undefined` and `[]` both mean "reject everything"

**Pros:**

- Strictly safer default: if a caller forgets to provide an allowlist,
  everything fails closed.
- No silent path through the validator.

**Cons:**

- **Breaks backward compatibility hard.** Many pre-audit call sites
  call `resolveSafePath(p)` without an options argument, expecting
  structural checks only. Changing the default to "reject all" would
  turn every sync job into an error the moment this code ships.
- Creates a cliff: callers must migrate all at once, which is the kind
  of change that gets rushed and creates regressions.

### Option B: `undefined` = "skip allowlist", `[]` = "reject all"

**Pros:**

- Backward-compatible: pre-audit call sites that pass no options keep
  working exactly as before (structural checks only, no allowlist).
- `[]` is an explicit opt-in to "lock this down, allow nothing" —
  useful for call sites that want to fail closed but haven't yet
  figured out what the legitimate roots are.
- Call sites that actually know their allowlist pass a non-empty array
  and get the strongest guarantee.
- Three-state is easy to reason about: _silence_ / _no_ / _yes-these_.

**Cons:**

- Two different "no roots" shapes can be confusing. A reader seeing
  `allowedRoots: undefined` has to remember it means "skip" not "empty."
- The distinction is subtle enough to warrant an ADR.

### Option C: Require an explicit mode enum

e.g., `{ mode: 'off' | 'locked' | 'restricted', roots?: string[] }`

**Pros:**

- Zero ambiguity: the intent is in the `mode` name.
- Self-documenting at every call site.

**Cons:**

- Verbose: every call site has to pass `{ mode: 'off' }` instead of
  just omitting the option. Adds ~60 call-site edits for no behavioural
  benefit.
- Migration pain: every existing Zod refine and adapter call needs
  updating simultaneously.
- The three-state `undefined`/`[]`/`[...]` rule is already clear once
  you know it; Option C just trades subtlety for boilerplate.

## Decision

**Option B.** Three-state semantics for `allowedRoots`:

| Argument shape                                                          | Meaning                                         |
| ----------------------------------------------------------------------- | ----------------------------------------------- |
| `options` absent / `options: undefined` / `{ allowedRoots: undefined }` | Skip allowlist — structural checks only         |
| `{ allowedRoots: [] }`                                                  | Reject all paths                                |
| `{ allowedRoots: ['a', 'b', …] }`                                       | Allow only paths inside one of the listed roots |

The structural checks (traversal, UNC, device, null byte, empty) apply
in all three states unconditionally.

## Consequences

**Positive:**

- Backward-compatible with all pre-audit call sites.
- Callers that want to lock a codepath down before figuring out their
  legitimate roots can pass `[]` as a staging state.
- Tests can easily exercise all three states by just varying the argument.
- CLAUDE.md's "Paths must go through `FilePathPolicy`" rule has a clean
  implementation — the default shape is always safe.

**Negative:**

- Reviewers reading `resolveSafePath(p)` have to remember that the
  absence of an allowlist is _structural-only_, not _reject-all_.
  **Mitigation:** the `file-path-policy.ts` module has a header
  comment documenting the three states, and this ADR is the long-form
  reference.
- A future contributor who reads only the call site and not the
  implementation could assume `undefined` means "locked down" and
  design a codepath that relies on that, leaving a false sense of
  security. **Mitigation:** every call site that needs the allowlist
  passes one explicitly; the convention is enforced by code review,
  not by the type system.

**Neutral:**

- The Zod `.optional()` on `LocalLocationSchema.path` and the
  `allowedRoots` option in `PathPolicyOptions` both use the same
  "undefined = skip" convention, which keeps the two layers consistent.

## References

- `packages/core/src/models/file-path-policy.ts:4–15` — header comment
  documenting the three states
- `packages/core/src/models/file-path-policy.ts::resolveSafePath` —
  implementation
- `packages/core/src/models/file-path-policy.spec.ts` — tests for each
  of the three states (including the "always deny" cases for app data
  dirs, which apply regardless of allowlist)
- `planung/audit-v0.1.9/phase-1-2-plan.md` — Task 2.1 (SEC-C2)
- CLAUDE.md — "Paths must go through `FilePathPolicy`" hard rule
