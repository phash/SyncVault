# ADR-004: keytar abstraction over direct DPAPI for AI API keys

**Status:** Accepted
**Date:** 2026-04-10
**Deciders:** audit-v0.1.9 — SEC-H3 (Task 2.6) implementation review

## Context

Before Phase 2 Task 2.6, SyncVault stored Anthropic / OpenAI / Mistral /
Gemini / custom provider API keys in the SQLite `settings` table,
encrypted with scrypt-derived AES-256-GCM. The key material was
derived from the machine hostname, which meant:

- The encryption was per-machine but not per-user. User B on the same
  Windows box with a copy of the `syncvault.db` file could decrypt
  User A's keys.
- The encryption was not hardware-backed — moving the DB to another
  machine with the same hostname would also decrypt.
- The derivation reused the hostname on every read, so a hostname
  change (e.g. domain join) would silently break decryption and lose
  the user's keys.

SEC-H3 asked: where should API keys live instead?

## Options considered

### Option A: Direct DPAPI (Windows Data Protection API)

Use `CryptProtectData` / `CryptUnprotectData` via a Node native binding
or N-API shim. Keys are encrypted at rest by a user-account-scoped
master key managed by Windows itself.

**Pros:**

- Strongest Windows-native story: DPAPI is the recommended Microsoft
  API for per-user secret storage on Windows.
- Hardware-backed on Windows 11+ with TPM.
- Zero dependencies at runtime (`crypt32.dll` is part of Windows).
- Exactly the trust boundary we want: only the same user account on
  the same machine can decrypt.

**Cons:**

- **Windows-only.** If SyncVault ever gets a macOS or Linux port
  (which Phase 8 explicitly planned for the mobile companion API),
  DPAPI becomes a `#ifdef WIN32` fork in our secret storage layer.
- Requires a Node native binding specifically for DPAPI. The N-API
  shims available on npm are thin wrappers with uneven maintenance.
- Does not interoperate with `keytar`-using tools for import/export
  of credentials.

### Option B: Store via `keytar`, which routes to OS-native keyrings

`keytar` is a maintained Node native addon that picks the right OS
secret store automatically:

- **Windows** → Credential Manager, which is DPAPI-backed
- **macOS** → Keychain
- **Linux** → libsecret / gnome-keyring / KWallet

The underlying storage is the same DPAPI on Windows — keytar is just
a cross-platform abstraction over it.

**Pros:**

- On Windows, the actual encryption is still DPAPI — we get the
  hardware-backed, per-user, per-machine guarantee.
- Cross-platform: the same code path works on macOS / Linux without
  any fork for the future companion port.
- Stable, well-maintained native addon (`keytar ^7.9.0`) with a
  simple three-function API (`setPassword`, `getPassword`,
  `deletePassword`).
- Pre-built binaries for every supported Node version — no rebuild
  pain in the electron-builder pipeline (already handled via
  `asarUnpack` + the predist workspace copy step).
- Per-entry naming lets us use a consistent schema across platforms:
  `service='SyncVault', account='ai-key-' + provider`.
- Any tool that knows the service/account names can read the keys for
  legitimate reasons (e.g. a support script that helps a user export
  their settings) without us having to write a custom export format.

**Cons:**

- Extra layer between SyncVault and DPAPI — if there's ever a keytar
  bug, Windows users are affected too.
- On Linux, the underlying keyring depends on which desktop environment
  is installed; headless-server use cases may hit an empty keyring.
  (Not relevant for SyncVault today, but would need a fallback for the
  relay-server deployment.)

### Option C: Put keys back into the SQLite DB with better key derivation

Keep the scrypt+AES approach but derive the key from a
Windows-account-scoped secret instead of the hostname.

**Pros:**

- No new dependency.
- Single file to back up / restore.

**Cons:**

- No matter how good the KDF, the ciphertext is in a user-owned
  SQLite file. If the user's file system is compromised (or they
  carelessly copy the DB to a shared location), the attacker has
  the ciphertext and can brute-force offline.
- Duplicates what the OS already does well. DPAPI / Keychain /
  libsecret exist precisely so applications don't have to solve this.

## Decision

**Option B: keytar.** The Phase 2 migration Task 2.6 moves all AI API
keys from the scrypt-encrypted settings table to keytar with the
service/account scheme `service='SyncVault', account='ai-key-' + provider`.
The legacy `_legacyDecryptApiKey` helper and the one-shot
`migrateAiKeysToKeytar` runner stay in place through v0.2.x so
existing installs upgrade cleanly, and are scheduled for removal
after v0.3.0 (see SEC-H3 in `phase-3-backlog.md`).

## Consequences

**Positive:**

- AI keys are now per-user, per-machine, and DPAPI-encrypted at rest
  on Windows — the strongest local-secrets guarantee available.
- Future cross-platform work (macOS / Linux) reuses the same code path
  unchanged.
- The SQLite DB is now credential-free — users can copy or back up the
  DB file without leaking API keys.
- The migration path is idempotent: the `'***'` sentinel marks migrated
  entries, so `migrateAiKeysToKeytar` is safe to call on every startup
  (no-op after the first pass).

**Negative:**

- New native dependency (`keytar ^7.9.0`) in the production bundle.
  Adds ~1 MB to the packaged installer and one more entry to
  `asarUnpack` in `electron-builder.yml`.
- Tests have to mock `keytar` because hitting the real OS keyring
  during test runs leaks state between runs. The mock is set up in
  `packages/service/src/routes/ai-routes.spec.ts` at the top of the
  file and is the established pattern for any future keytar-using
  test.
- On Linux without a running keyring daemon (headless server), keytar
  calls fail. The embedded service is Electron-only for now, so this
  is not a current issue — but the relay server CLI (PERF/P8 backlog)
  will need a fallback if it ever stores secrets via keytar.

**Neutral:**

- The migration runner logs every step through the shared Winston
  logger (after CODE-C2), so support engineers can trace a failed
  upgrade.

## References

- `packages/service/src/routes/ai-routes.ts` — `migrateAiKeysToKeytar`
  and the legacy decrypt helper
- `packages/service/src/routes/ai-routes.spec.ts` — keytar mock setup
  and migration tests
- `packages/app/electron-builder.yml:22` — `asarUnpack` entry for
  `node_modules/keytar/build/Release/*.node`
- `planung/audit-v0.1.9/phase-1-2-plan.md` — Task 2.6 (SEC-H3)
- `planung/audit-v0.1.9/phase-3-backlog.md` — SEC-H3 follow-up
  (deprecation and removal in v0.3.0+)
- CLAUDE.md — "AI API keys live in the OS keyring via `keytar`, NOT
  in the settings DB" hard rule
