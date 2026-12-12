#!/usr/bin/env bash
# Populate .win-build/share/ for the dockur Windows build, then you can run
#   docker compose -f .win-build/docker-compose.yml up -d
# Re-run this + `docker compose restart` to rebuild after a source change.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
CERTDIR="${SYNCVAULT_CERT_DIR:-$HOME/.syncvault-codesign}"
SHARE="$HERE/share"

[ -f "$CERTDIR/syncvault-codesign.pfx" ] || { echo "Missing cert at $CERTDIR — generate it first." >&2; exit 1; }
# The mrd-report-1 key baked into the build (scripts/write-report-config.mjs).
REPORT_KEY_FILE="${SYNCVAULT_REPORT_KEY_FILE:-$HOME/.config/syncvault/report-key}"
[ -f "$REPORT_KEY_FILE" ] || { echo "Missing report key at $REPORT_KEY_FILE — see docs/release-build.md." >&2; exit 1; }

rm -rf "$SHARE/src" "$SHARE/out"
rm -f "$SHARE/build-result.txt"
mkdir -p "$SHARE/src" "$SHARE/out"

echo "Staging source (git archive HEAD = $(git -C "$REPO" rev-parse --short HEAD)) ..."
git -C "$REPO" archive HEAD | tar -x -C "$SHARE/src"

echo "Staging signing cert + password + build.bat ..."
cp "$CERTDIR/syncvault-codesign.pfx" "$SHARE/cert.pfx"
cp "$CERTDIR/password.txt" "$SHARE/cert-pass.txt"
cp "$REPORT_KEY_FILE" "$SHARE/report-key.txt"
# CRLF: cmd.exe misses a `goto` label in an LF-only batch file (the fail
# path never ran and build-result.txt was never written, 0.12.1).
sed "s/\r$//; s/$/\r/" "$HERE/build.bat" > "$SHARE/build.bat"

echo "Staged into $SHARE:"
ls -la "$SHARE"
