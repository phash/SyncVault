#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# SyncVault — rebuild native modules for Electron
# ---------------------------------------------------------------------------
#
# Electron bundles its own Node, whose ABI differs from the host Node's (as of
# 2026-06: Electron 42.x = ABI 146 vs host Node 26.x = ABI 147). A plain `npm install`
# compiles `better-sqlite3`, `keytar`, `ssh2`, and other native modules
# against the host ABI. Electron then refuses to load them at startup with:
#
#   The module '...better-sqlite3...' was compiled against a different
#   Node.js version using NODE_MODULE_VERSION 147. This version of
#   Node.js requires NODE_MODULE_VERSION 146.
#
# This script rebuilds every native module against Electron's ABI.
#
# Usage:
#   bash scripts/rebuild-for-electron.sh
#
# When you need to switch BACK to the host Node ABI (e.g. before running
# `npm test` / vitest which runs under the host Node):
#
#   npm rebuild better-sqlite3 keytar
#
# Or just run `npm run ci:local:ci` — it has an `npm rebuild` pre-step
# that self-heals the ABI state.
# ---------------------------------------------------------------------------

set -euo pipefail

cd "$(dirname "$0")/.."

ELECTRON_VERSION=$(node -p "require('electron/package.json').version")
echo "Rebuilding native modules for Electron ${ELECTRON_VERSION}..."

npx @electron/rebuild -f --version "$ELECTRON_VERSION"

echo
echo "✓ Native modules rebuilt for Electron."
echo
echo "If you later run 'npm test' (vitest) and it fails with an ABI"
echo "mismatch, restore the host Node ABI with:"
echo "  npm rebuild better-sqlite3 keytar"
