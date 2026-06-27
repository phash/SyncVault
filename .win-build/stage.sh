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

rm -rf "$SHARE/src"
mkdir -p "$SHARE/src" "$SHARE/out"

echo "Staging source (git archive HEAD = $(git -C "$REPO" rev-parse --short HEAD)) ..."
git -C "$REPO" archive HEAD | tar -x -C "$SHARE/src"

echo "Staging signing cert + password + build.bat ..."
cp "$CERTDIR/syncvault-codesign.pfx" "$SHARE/cert.pfx"
cp "$CERTDIR/password.txt" "$SHARE/cert-pass.txt"
cp "$HERE/build.bat" "$SHARE/build.bat"

echo "Staged into $SHARE:"
ls -la "$SHARE"
