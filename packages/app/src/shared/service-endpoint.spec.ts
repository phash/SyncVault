// ---------------------------------------------------------------------------
// SyncVault — every client reaches port 7432 on the address it is bound to (H-1)
// ---------------------------------------------------------------------------
// The service binds 127.0.0.1. A client that says `localhost` reaches ::1
// first on Windows — a port any unprivileged process can take. This guard
// fails when any client base URL, the CLI, an e2e helper or a CSP
// `connect-src` names a different host than the bind host.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  SERVICE_BASE_URL,
  SERVICE_CLIENT_HOST,
  SERVICE_CLIENT_PORT,
  SERVICE_WS_BASE_URL,
} from './service-endpoint.js';
const APP_DIR = path.resolve(__dirname, '..', '..');
const REPO_DIR = path.resolve(APP_DIR, '..', '..');

/**
 * The service's constants, read as SOURCE: the app's tsconfig (rootDir
 * `src`) cannot import another package's `.ts`, and the built `dist` may be
 * stale. The URL lines must be derived from `SERVICE_HOST`, not spelled out.
 */
const CONSTANTS_SRC = readFileSync(
  path.join(REPO_DIR, 'packages/service/src/constants.ts'),
  'utf8',
);
const serviceConstants = {
  SERVICE_HOST: /export const SERVICE_HOST = '([^']+)';/.exec(CONSTANTS_SRC)?.[1],
  SERVICE_PORT: Number(/export const SERVICE_PORT = (\d+);/.exec(CONSTANTS_SRC)?.[1]),
  baseUrlLine: /export const SERVICE_BASE_URL = (.+);/.exec(CONSTANTS_SRC)?.[1],
  wsUrlLine: /export const SERVICE_WS_URL = (.+);/.exec(CONSTANTS_SRC)?.[1],
};

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === 'report' || name === 'test-results') continue;
      out.push(...filesUnder(full));
    } else if (/\.(ts|tsx|html)$/.test(name) && !/\.spec\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** `connect-src` sources of a CSP string. */
function connectSrc(csp: string): string[] {
  const directive = csp
    .split(';')
    .map((d) => d.trim())
    .find((d) => d.startsWith('connect-src'));
  return directive === undefined ? [] : directive.split(/\s+/).slice(1);
}

describe('service endpoint (H-1)', () => {
  it('names the exact host and port the service binds', () => {
    expect(SERVICE_CLIENT_HOST).toBe(serviceConstants.SERVICE_HOST);
    expect(SERVICE_CLIENT_PORT).toBe(serviceConstants.SERVICE_PORT);
    expect(SERVICE_BASE_URL).toBe(`http://${serviceConstants.SERVICE_HOST}:7432`);
    expect(SERVICE_WS_BASE_URL).toBe(`ws://${serviceConstants.SERVICE_HOST}:7432`);
    // The service's own URLs follow its bind host — no second literal.
    expect(serviceConstants.baseUrlLine).toBe('`http://${SERVICE_HOST}:${SERVICE_PORT}`');
    expect(serviceConstants.wsUrlLine).toBe('`ws://${SERVICE_HOST}:${SERVICE_PORT}`');
  });

  it('no client source, e2e helper or the CLI reaches port 7432 through localhost', () => {
    const files = [
      ...filesUnder(path.join(APP_DIR, 'src')),
      ...filesUnder(path.join(APP_DIR, 'e2e')),
      path.join(APP_DIR, 'index.html'),
      path.join(REPO_DIR, 'packages', 'service', 'src', 'cli', 'cli.ts'),
    ];
    const offenders = files.filter((f) => /localhost:7432/.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => path.relative(REPO_DIR, f))).toEqual([]);
  });

  it('the CLI talks to the bind host', () => {
    const cli = readFileSync(path.join(REPO_DIR, 'packages/service/src/cli/cli.ts'), 'utf8');
    const line = /const API_BASE = (.+);/.exec(cli)?.[1] ?? '';
    expect(line.includes(`'${SERVICE_BASE_URL}'`) || line.includes('SERVICE_BASE_URL')).toBe(true);
  });

  it('every CSP connect-src allows exactly the bind host for port 7432', () => {
    const main = readFileSync(path.join(APP_DIR, 'src/main/electron-main.ts'), 'utf8');
    const html = readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
    const policies = [
      ...[...main.matchAll(/"(default-src[^"]+)"/g)].map((m) => m[1]!),
      ...[...html.matchAll(/content="(default-src[^"]+)"/g)].map((m) => m[1]!),
    ];
    // prod header, dev header, meta tag
    expect(policies).toHaveLength(3);
    for (const csp of policies) {
      const sources = connectSrc(csp).filter((s) => s.endsWith(':7432'));
      expect(sources.sort()).toEqual([SERVICE_BASE_URL, SERVICE_WS_BASE_URL].sort());
    }
  });
});
