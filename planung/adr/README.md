# SyncVault — Architecture Decision Records

This directory contains ADRs — short structured notes that capture a single
architectural decision, the context that forced the choice, the options that
were considered, the decision itself, and the consequences. Each ADR is a
point-in-time document and should not be rewritten after it lands; if the
decision changes, supersede it with a new ADR that references the old one
by number.

## Format

We use a lightweight variant of the standard Nygard template:

```
# ADR-NNN: <short title>

**Status:** proposed | accepted | superseded by ADR-NNN | deprecated
**Date:** YYYY-MM-DD
**Deciders:** <who>

## Context
<why this decision needs to be made now>

## Options considered
<at least two, with trade-offs>

## Decision
<the chosen option>

## Consequences
<positive, negative, neutral>

## References
<links to code, commits, related ADRs>
```

Number ADRs sequentially. File names use the pattern `NNN-short-kebab-slug.md`.

## Index

| #                                          | Title                                                 | Status   |
| ------------------------------------------ | ----------------------------------------------------- | -------- |
| [001](./001-autodownload-off.md)           | Keep `autoDownload: false` even with code signing     | Accepted |
| [002](./002-embedded-service-auth.md)      | The embedded service must enforce authentication      | Accepted |
| [003](./003-file-path-policy-semantics.md) | FilePathPolicy `undefined` / `[]` / `[...]` semantics | Accepted |
| [004](./004-keytar-over-dpapi-direct.md)   | keytar abstraction over direct DPAPI for AI API keys  | Accepted |

## Who should write an ADR?

Anyone making a change that future contributors might reasonably second-guess.
The test is: "would a new maintainer six months from now look at this code,
think 'that's a weird choice', and want a paragraph explaining why?" If yes,
write an ADR before merging.

Things that are NOT ADR-worthy:

- Bug fixes that restore the documented intent
- Adding a new feature that the roadmap already promised
- Refactors that don't change external behaviour
- Version bumps, lint fixes, test updates

Things that ARE ADR-worthy:

- Choosing a dependency over a built-in alternative
- Deliberate "keep the less ergonomic option" decisions (defense-in-depth,
  layering rules, backward compatibility)
- Security posture trade-offs
- Layer-crossing refactors (like CODE-C2's logger injection)
- Decisions that the code itself cannot make obvious via its shape
