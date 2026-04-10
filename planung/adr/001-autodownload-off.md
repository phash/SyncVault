# ADR-001: Keep `autoDownload: false` even with code signing

**Status:** Accepted
**Date:** 2026-04-10
**Deciders:** audit-v0.1.9 review (SEC-C7 + follow-up review)

## Context

SyncVault uses `electron-updater` to fetch new versions from GitHub releases.
The library exposes two boolean flags that control the silence level of the
update flow:

- `autoDownload` — when `true`, the update binary is fetched in the background
  as soon as `autoUpdater.checkForUpdates()` finds a newer version.
- `autoInstallOnAppQuit` — when `true`, a fetched update is installed the next
  time the app exits.

The Phase 2 audit (Task 2.3 / SEC-C7) added Authenticode code signing for
the NSIS installer and portable binary, and set
`verifyUpdateCodeSignature: true` in `electron-builder.yml`. That change
gives the auto-updater a cryptographic guarantee that any binary it fetches
was built and signed by us — the updater rejects unsigned or tampered
installers at parse time, before the user sees them.

A reasonable reading of the post-code-signing state is: "the signature is
authoritative, so we should trust the updater to download and install
automatically." The reviewer asked explicitly during the Phase 2 intensive
review whether `autoDownload: false` should now be flipped to `true`.

## Options considered

### Option A: Flip `autoDownload` to `true` after code signing

**Pros:**

- One less click for the user between "update available" and "running the
  new version."
- Matches the default behaviour of most consumer desktop apps.
- The signature check already proves authenticity and integrity.

**Cons:**

- Defeats defense-in-depth. If the GitHub release pipeline is ever
  compromised AND the attacker also obtains the signing key, the user has
  no human-in-the-loop gate to notice the anomaly. Code signing gives us
  authenticity but not anomaly detection.
- Silently consumes bandwidth on metered connections — a user on a hotel
  or mobile connection cannot easily notice that a ~100 MB binary just
  downloaded in the background.
- Breaks the principle that a backup tool should never take action the
  user didn't ask for. SyncVault users value auditability over
  ergonomics; they expect to see every network activity the app performs.

### Option B: Keep `autoDownload: false`, require a user click

**Pros:**

- Defense-in-depth: the user sees an "Update available" notification and
  has to click Download before any bytes move. A compromised release
  pipeline + stolen signing key would still require social engineering
  the user into clicking Download, not just silently pushing a patch.
- Bandwidth predictable: every network request the app makes is traceable
  to a user action.
- No regression for users who disable updates entirely — the download
  button is simply never clicked.
- Matches the user research: SyncVault's target audience is IT admins and
  prosumers who reject "auto-magic" behaviour in backup tooling.

**Cons:**

- One extra click per update.
- Slightly more code in the renderer to wire up the Download button
  and the `update:download-progress` event.

## Decision

**Keep `autoDownload: false`.** The value of the user-visible gate is
higher than the cost of one click per release. Code signing is the
cryptographic layer; the manual download button is the behavioural
layer, and they complement each other — neither replaces the other.

`autoInstallOnAppQuit` stays `true`: once the user has explicitly
clicked Download, they have already consented, and installing the
downloaded binary on next quit is the least surprising outcome.

## Consequences

**Positive:**

- Compromised release pipeline + stolen signing key cannot silently
  push a patch to every install.
- Users on metered connections never see a surprise download.
- The Update page becomes the single place where a human sees every
  network handshake — useful as a transparency signal.

**Negative:**

- Users have to click "Download" after "Check for updates" — two clicks
  to start an update, not one.
- We carry renderer UI code (UpdatePage, update:\* IPC events) that a
  fully automatic updater would not need.

**Neutral:**

- The code-signing configuration in `electron-builder.yml` is unchanged
  and continues to do its job.

## References

- `packages/app/src/main/auto-updater.ts:70–77` — the `autoDownload = false`
  - `autoInstallOnAppQuit = true` pair with its defensive comment
- `packages/app/electron-builder.yml:69` — `verifyUpdateCodeSignature: true`
- `planung/audit-v0.1.9/phase-1-2-plan.md` — Task 2.3 (SEC-C7 code signing)
- `planung/audit-v0.1.9/phase-3-backlog.md` — mentions this ADR as one of
  the canonical places the decision is documented
