# 0.11.2 — "Fehler an den Entwickler schicken" + installer pre-run

Date: 2026-11-15 · Status: approved approach (owner: A = upload to own server,
1 = small Node receiver, a = mail notification)

## Intent

Field failures (the domain controller update, 0.10.2's held file) were
diagnosed by the owner asking for screenshots over RDP and for logs copied by
hand. 0.11.2 gives the user one button that sends the developer everything
needed — description, version, mode, recent logs, the setup log — and tells
the user a report ID to quote. Second part: the installer stops showing
electron-builder's "SyncVault kann nicht geschlossen werden" box when the old
uninstaller refuses to run (domain controller, exit 1223).

Product words: easy (one dialog, no file hunting), stable (sending a report
can never break the app or a sync), and private (the user sees exactly what
leaves the machine and nothing leaves without their tick).

## Goals

- In-app dialog: description (required), optional reply e-mail, per-file
  preview of what is sent, consent checkbox, Send. Result: report ID shown,
  copyable; failure shown with the reason and a "save as file" fallback.
- Receiver on `https://syncvault.mr-development.de/api/report`: validates,
  stores, mails the owner a short notice, answers the ID.
- Installer: no "cannot be closed" box when the old uninstaller fails; the
  move-aside fallback (0.11.1) runs before electron-builder's 5-attempt loop.

## Non-goals

- No automatic / crash-triggered sending. Only the user's click sends.
- No screenshots, no DB, no job definitions with credentials, no settings
  dump. No telemetry.
- No reply channel inside the app (the owner answers by mail if given).
- No admin UI for reports (files + a `report-list.sh` on the server).

## Anti-goals (failure even if it "works")

- Anything sent without the user having seen it.
- A secret (token, password, API key, SMTP pass) in a report.
- The receiver becoming an open file drop / spam relay (size, rate, schema
  limits; the mail notice never contains user-controlled text in headers).
- The renderer talking to the internet (CSP `connect-src` stays 127.0.0.1).

## Approaches (decided)

1. **Small Node container `syncvault-report`** — CHOSEN. Node 24 alpine,
   `node:http`, one dependency (`nodemailer`). Stores reports as files.
2. Same + MRD ticket — rejected for now (second platform holding logs).
3. App posts to the MRD API directly — rejected (API key in every app).
   mailto / app SMTP — rejected (no mail client on a DC; SMTP rarely set).

## Part 1 — App

### Where

- `HelpPage` (Hilfe) gets a section "Problem melden" with the button
  "Fehler an den Entwickler schicken" → opens `ErrorReportDialog`.
- Settings › Über/Info (wherever the version is shown) links the same dialog.
- The UpdatePage failure state links it too (update failures are the main case).

### What is collected (Electron main, `src/main/error-report.ts`)

Collected only when the dialog opens:

| Item             | Source                                                                                                                                  | Limit       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `meta`           | app version, `process.platform`, `os.release()`, arch, Electron version, mode (`app` / `service` from the service link), locale, uptime | —           |
| `app-log`        | newest file(s) in `userData/logs`                                                                                                       | last 200 KB |
| `setup-log`      | Windows: `C:\Program Files\SyncVault.setup-log\setup.log` (path from `process.env.ProgramFiles`) if readable                            | last 200 KB |
| `service-health` | `GET /health` of the linked service (JSON)                                                                                              | —           |
| `recent-runs`    | `GET /api/runs?limit=20` status/error columns only (job name, status, error code + message, timestamps)                                 | 20 rows     |
| `service-log`    | service mode: newest service log file only if the app can read it (admin-only dir → usually skipped; the item then says "nicht lesbar") | last 200 KB |

Total payload cap 2 MB (JSON, UTF-8); items are truncated from the start
(keep newest lines), each truncation marked `…[gekürzt]`.

**Scrub pass** (`scrubReportText`, shared by preview and send — the preview
shows the scrubbed text, so what you see is what is sent): `Bearer <x>`,
`token=`/`"token":`, `password`/`pass`/`secret`/`apiKey`/`*Key` key-value
pairs, `authorization` headers, the client token format, e-mail addresses
except the reply address the user typed. Paths, computer and user names stay
(needed for diagnosis; the preview says so in one sentence).

### Dialog (renderer, `ErrorReportDialog.tsx`)

```
┌ Fehler an den Entwickler schicken ─────────────────────────┐
│ Was ist passiert? *                                         │
│ [textarea, 10–5000 Zeichen]                                 │
│ Antwort an (optional): [e-mail]                             │
│                                                             │
│ Folgendes wird gesendet:                                    │
│ [x] Programminfo (Version, Windows, Modus)        ▸ ansehen │
│ [x] Programm-Protokoll (letzte 200 KB)            ▸ ansehen │
│ [x] Setup-Protokoll                               ▸ ansehen │
│ [x] Letzte Läufe (20)                             ▸ ansehen │
│ [ ] Dienst-Protokoll — nicht lesbar                         │
│ Pfade und Rechnernamen bleiben sichtbar; Passwörter und     │
│ Schlüssel werden entfernt.                                  │
│ [ ] Ich habe geprüft, was gesendet wird.                    │
│ Ziel: syncvault.mr-development.de · Datenschutz ↗           │
│                    [Als Datei speichern] [Abbrechen] [Senden]│
└─────────────────────────────────────────────────────────────┘
```

Send disabled until description ≥ 10 chars and consent ticked. Success view:
"Danke! Bericht-Nr. SV-20261115-7K3QXZ" + copy button. Error view: reason
(offline, 429 "zu viele Berichte, später erneut", 413, server error) and
"Als Datei speichern" (writes the same JSON via the save dialog — for
machines without internet; the user mails it).

### Transport

- Main process only: IPC `report:collect` → preview items; `report:send`
  with `{description, contact, includedItemIds}` → main rebuilds the payload
  from its own collected snapshot (renderer never supplies log text), sends.
- Electron `net.fetch` (builder call: honours the Windows proxy; Node's
  `fetch` does not) — `net.fetch('https://syncvault.mr-development.de/api/report', { method: 'POST',
redirect: 'error', signal: AbortSignal.timeout(30000) })`, JSON body,
  header `X-SyncVault-Version`. URL is a constant in
  `src/shared/project-links.ts`. No retry loop (one click = one request).
- `report:save` writes the JSON through `dialog.showSaveDialog`.
- Preload + `preload.d.ts` + `preload.spec.ts` extended (CLAUDE.md rule).

### i18n

All strings in de/en/it/fr/es (`_many` forms where plurals).

## Part 2 — Receiver (`website/report-api/` in this repo, deployed to `/opt/syncvault/report-api`)

- `server.mjs`, `node:http`, listens `0.0.0.0:8080` in the container.
  `POST /api/report` only; everything else 404. `GET /api/report/health`
  → 200 for checks.
- Limits: `Content-Type: application/json`; body ≤ 3 MB (counted while
  streaming, 413 beyond, connection closed); 45 s body timeout (longer than the app's 30 s send timeout, so a slow uplink is not cut off).
- Schema (hand-written validator, no deps): `{schema:1, description:string
10..5000, contact?: string ≤ 200 matching a simple e-mail regex,
meta: object (≤ 30 string/number fields, each ≤ 500 chars),
items: [{id: /^[a-z0-9-]{1,32}$/, title ≤ 100, text ≤ 1 MB}] ≤ 10}`.
  Anything else → 400.
- Rate limit: per client IP 5/hour and 20/day (in memory, IP hashed with a
  per-process random salt), global 200/day → 429 with `Retry-After`. Client
  IP = first `X-Forwarded-For` entry. Builder call: syncvault-web's
  `Caddyfile-web` (server copy) gets `servers { trusted_proxies static
private_ranges }`, otherwise its Caddy replaces XFF with caddy-proxy's
  address and every user shares one limit. The receiver is reachable only on
  the internal network.
- Storage: `/reports/<YYYY-MM-DD>/<id>/report.json` (as received, plus
  `receivedAt`, `appVersionHeader`; NO IP stored) and `items/<id>.txt` for
  easy reading. Dir mode 0700, files 0600, container user `node` (uid 1000)
  owning the bind mount `/opt/syncvault/reports`. Retention: 90 days,
  swept at start and every 24 h.
- ID: `SV-YYYYMMDD-` + 6 chars Crockford base32 from `crypto.randomBytes`.
- Mail notice (nodemailer, `mail.mr-development.de:465`, TLS verified, creds
  from `/opt/syncvault/report-api/.env`: `SMTP_USER`, `SMTP_PASS`,
  `SMTP_FROM`, `REPORT_NOTIFY_TO`). Fixed subject `SyncVault-Bericht <id>
(<version>)` — version validated `^\d+\.\d+\.\d+$` else `?`. Body: id,
  version, platform, mode, contact, first 1000 chars of the description,
  path on the server. No log text. A mail failure is logged and does NOT
  fail the request (the report is stored). Max 50 mails/day.
- Response `201 {"id": "SV-…"}`.
- Container: `node:24-alpine`, `read_only: true` root FS, tmpfs `/tmp`,
  `no-new-privileges`, 96 MB memory, networks `caddy-proxy` (for
  syncvault-web) + `shared-services` (for the mailserver alias).
- Routing: `Caddyfile-web` of syncvault-web gets
  `handle /api/report* { reverse_proxy syncvault-report:8080 }` before the
  file server; only `syncvault-web` is restarted, never `caddy-proxy`.
  The central CSP is unaffected (the site page does not call the API).
- Tests: `node --test` specs next to the code (validator, limits, rate
  limit, ID format, storage layout, mail failure not failing); a
  `npm test` in `website/report-api` wired into `scripts/ci` as a step.
- `report-list.sh` on the server: newest 20 reports with id, version,
  first line of the description.

## Part 3 — Website

- `datenschutz.html`: new section "Fehlerberichte aus der App": what is
  sent, only on click, stored 90 days on the VPS in Germany, no IP stored,
  contact address optional, purpose = support (Art. 6 (1) b/f DSGVO),
  deletion on request with the report ID.
- `hilfe.html`: short paragraph "Problem melden" pointing at the button.
- `changelog.html` section 0.11.2.

## Part 4 — Installer pre-run (`installer.nsh`)

At the end of `customCheckAppRunning` (after the daemon stash, non-uninstaller
build), when HKLM `${UNINSTALL_REGISTRY_KEY}` has an `UninstallString`,
`${INSTALL_REGISTRY_KEY}` `InstallLocation` equals `$INSTDIR` and the
uninstaller file exists:

1. Copy the old uninstaller to `$PLUGINSDIR\sv-old-uninstaller.exe`, run it
   up to 3 times, 2 s apart (builder call: a scanner's short lock gets a normal
   uninstall; exit 1223 = UAC refusal is deterministic → no retry): `/S /KEEP_APP_DATA /allusers --updated [--keep-shortcuts when
KeepShortcuts=true] _?=$INSTDIR` (same arguments electron-builder uses).
   Log the exit code.
2. Exit 0 → the uninstaller removed its registry keys; electron-builder's
   loop finds no entry and does nothing.
3. Exit ≠ 0 → `svDiagnose`, `svSetAsideOldInstall`. Moved → electron-builder's
   loop cannot launch the (moved) uninstaller → `svUninstallCheck`'s
   "could not be launched" branch → go on (log it as expected). Not moved →
   leave everything to electron-builder's loop and the 0.11.1 fallback.

Builder calls: when the move aside itself fails (a folder truly held), the
box from electron-builder's loop stays — a real blocker the user must close.
A stale per-user (HKCU) entry is out of scope (never seen in the field).

Tests: `repo-tooling.spec.ts` (compile + structure: pre-run after the stash,
arguments, set-aside on failure); VM: `probe-old-uninstaller.ps1` U1 also
runs INTERACTIVELY and asserts no "cannot be closed" box; update-running R3
asserts no box; upgrade + blockers gates unchanged.

## Left to the builder

File/component names, exact CSS, test file layout, how `report-list.sh`
prints, the precise scrub regex set (must cover the listed classes and be
unit-tested).
