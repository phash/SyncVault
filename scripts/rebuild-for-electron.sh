#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# SyncVault — rebuild native modules for Electron
# ---------------------------------------------------------------------------
#
# Electron 40.8.5 ships Node 24.14.0 (ABI 143). If your host Node version
# uses a different ABI (e.g. Node 25.x with ABI 141), a plain `npm install`
# compiles `better-sqlite3`, `keytar`, `ssh2`, and other native modules
# against the host ABI. Electron then refuses to load them at startup with:
#
#   The module '...better-sqlite3...' was compiled against a different
#   Node.js version using NODE_MODULE_VERSION 141. This version of
#   Node.js requires NODE_MODULE_VERSION 143.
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

ELECTRON_VERSION=$(node -p "require('./packages/app/package.json').devDependencies.electron" | sed 's/^[\^~]//')
echo "Rebuilding native modules for Electron ${ELECTRON_VERSION}..."

npx @electron/rebuild -f --version "$ELECTRON_VERSION"

echo
echo "✓ Native modules rebuilt for Electron."
echo
echo "If you later run 'npm test' (vitest) and it fails with an ABI"
echo "mismatch, restore the host Node ABI with:"
echo "  npm rebuild better-sqlite3 keytar"
