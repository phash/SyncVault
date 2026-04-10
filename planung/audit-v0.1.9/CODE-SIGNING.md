# SyncVault Code Signing — Operator Runbook

## Overview

SyncVault Phase 2 Task 2.3 adds code signing configuration to
electron-builder. This document describes how to obtain a certificate
and produce a signed release build.

## Why sign?

- Windows SmartScreen warns users about unsigned executables, scaring
  away legitimate downloads.
- electron-updater (with `verifyUpdateCodeSignature: true` in
  `electron-builder.yml`) refuses to install an update unless the
  downloaded installer is signed by a certificate whose Subject CN
  matches the `publisherName` in `electron-builder.yml`. Without
  signing, every future update install fails with a signature mismatch
  error.
- A compromised build or transit-tampered installer cannot impersonate
  a signed build.

## Where the signing config lives

`packages/app/electron-builder.yml`, inside the `win:` block:

```yaml
win:
  signingHashAlgorithms:
    - sha256
  publisherName: SyncVault
  verifyUpdateCodeSignature: true
```

These keys are **always present** in the YAML. electron-builder only
activates signing when `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` (or
`CSC_LINK` / `CSC_KEY_PASSWORD` for standard non-EV certs) are set in
the environment. If neither is set the build produces unsigned binaries,
which is fine for local dev.

The custom sign hook at `packages/app/scripts/sign.ts` is a **stub**
kept for documentation. electron-builder's built-in signtool integration
(triggered by the env vars above) is the active path; the stub is not
wired into `electron-builder.yml` and does not run during a normal
build.

## Certificate options

### Option A — EV Code Signing Certificate (recommended for production)

Buy from a trusted CA: DigiCert, Sectigo, SSL.com, GlobalSign.

- Comes on a hardware token (HSM, USB key).
- Immediate Windows SmartScreen reputation.
- ~$300-600/year.
- Requires identity verification (business documents).

### Option B — Standard (OV) Code Signing Certificate

Same vendors, cheaper (~$80-200/year). No hardware token — stored as
a `.pfx` file on disk. Windows SmartScreen reputation builds up over
time as more users download signed builds (may take months).

### Option C — Self-signed (DEV/TEST ONLY)

For local testing only. Use `packages/app/scripts/create-test-cert.ps1`.
Windows will still warn users about untrusted publisher. Do NOT use
for public releases.

## Signing procedure

### Prerequisites

- Signed certificate file (`.pfx`) — either from a CA or generated via
  `create-test-cert.ps1`
- Certificate password
- Windows build machine with `signtool.exe` (part of Windows SDK,
  bundled with Visual Studio)

### Environment variables

Set two env vars before running `npm run dist`:

```powershell
$env:WIN_CSC_LINK = "C:\path\to\certificate.pfx"
$env:WIN_CSC_KEY_PASSWORD = "your-cert-password"
```

electron-builder will automatically pick these up.

> **Alternative:** For standard (non-EV) certs you may use the
> `CSC_LINK` / `CSC_KEY_PASSWORD` pair instead. electron-builder
> checks both; `WIN_CSC_*` takes precedence on Windows.

### Build the signed installer

```powershell
# From the repo root
taskkill //F //IM electron.exe
node packages/app/scripts/prep-wincodesign.mjs
npm run build --workspaces --if-present
cd packages/app
npm run dist
cd ../..
```

The output appears in `packages/app/dist/installer/`.

### Verify the signature

1. Open the installer EXE in Windows Explorer.
2. Right-click → Properties → Digital Signatures tab.
3. Verify:
   - Name of signer matches the certificate Subject CN (`SyncVault` in
     our config).
   - Digest algorithm is SHA-256.
   - Timestamp is present (from `timestamp.digicert.com` by default).
   - Certificate chain is valid (click "Details" → "View Certificate").

Or via PowerShell:

```powershell
Get-AuthenticodeSignature "packages\app\dist\installer\SyncVault Setup 0.1.9.exe"
```

Expected output: `Status: Valid`.

### Troubleshooting

| Error                                                   | Likely cause               | Fix                                                                                                              |
| ------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `signtool: command not found`                           | Windows SDK not installed  | Install the Windows SDK or use the signtool bundled with Visual Studio's "Desktop development with C++" workload |
| `electron-builder: signing skipped`                     | Env vars not set           | Verify `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` are set in the **current** shell session                        |
| `SignerSign() failed (-2146885623)`                     | Wrong password             | Check `WIN_CSC_KEY_PASSWORD` value                                                                               |
| `Unable to load publisher information from certificate` | Corrupted PFX              | Re-export the certificate or regenerate it                                                                       |
| SmartScreen warning after signing                       | Self-signed or new OV cert | Expected for self-signed. OV rep builds over time. Buy EV cert for instant trust.                                |

## Test build with self-signed cert

```powershell
# Generate a local self-signed cert (run as Administrator)
pwsh packages/app/scripts/create-test-cert.ps1

# The script writes a .env.signing.local — load it:
# (PowerShell)
$env:WIN_CSC_LINK = "E:\claude\fileSync\packages\app\build\test-cert.pfx"
$env:WIN_CSC_KEY_PASSWORD = "SyncVaultTest2026"

# Build
cd packages/app
npm run dist
cd ../..
```

The resulting installer will be signed with the self-signed cert.
Windows will still show SmartScreen warnings because the cert is
not trusted by any Windows CA, but the signature chain is verifiable:

```powershell
Get-AuthenticodeSignature "packages\app\dist\installer\SyncVault Setup 0.1.9.exe"
# Status should be "UnknownError" (self-signed, not in CA store) rather than
# "NotSigned". A real CA cert will show "Valid".
```

## Before publishing a release

1. Sign the build with a **real** (non-self-signed) certificate.
2. Verify the signature via Explorer Properties or PowerShell.
3. Test the `electron-updater` flow on a clean Windows VM:
   - Install v0.1.8 (previous signed release).
   - Trigger check for update → expect the "Update Available" notification.
   - Click the Download button in the app → expect download completes.
   - Click Install → expect install succeeds with no SmartScreen warning.
4. Confirm `verifyUpdateCodeSignature` rejects a tampered binary (optional
   destructive test on the VM only):
   - Modify one byte of the installer and attempt install from that path.
   - electron-updater should abort with a signature mismatch error.

If any step fails, abort the release. A broken signing chain is worse
than no signing — users whose installs fail may lose trust in the
product entirely.

## CI/CD integration

For GitHub Actions, store the cert as a base64-encoded repository secret:

```powershell
# Convert PFX to base64
[System.Convert]::ToBase64String([System.IO.File]::ReadAllBytes("cert.pfx")) | clip
```

Add two GitHub Actions secrets:

- `WIN_CSC_LINK` — the base64 string (electron-builder accepts base64 directly)
- `WIN_CSC_KEY_PASSWORD` — the certificate password

In the workflow YAML (see `.github/workflows/release.yml`):

```yaml
env:
  WIN_CSC_LINK: ${{ secrets.WIN_CSC_LINK }}
  WIN_CSC_KEY_PASSWORD: ${{ secrets.WIN_CSC_KEY_PASSWORD }}
```

electron-builder will auto-detect and use them without any additional
configuration.
