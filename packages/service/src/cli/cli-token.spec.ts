// ---------------------------------------------------------------------------
// Review 2026-11-12 #174: the CLI trusted a dev sidecar token file in the
// user's profile before the service database. A planted file made the CLI
// fail the identity check against the real service — or, with the service
// stopped, pass it against a listener holding the planted token.
// ---------------------------------------------------------------------------
// Its own file: `getAuthToken` memoises the token per process, and cli.spec.ts
// resolves it from SYNCVAULT_TOKEN long before this test would run.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { challengeMac } from '../auth.js';

describe('CLI token resolution (#174)', () => {
  let tmp: string;
  const saved = { ...process.env };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'sv-cli-token-'));
    const home = join(tmp, 'home');
    mkdirSync(join(home, 'AppData', 'Roaming', '@syncvault', 'app'), { recursive: true });
    writeFileSync(
      join(home, 'AppData', 'Roaming', '@syncvault', 'app', 'dev-auth-token'),
      'planted',
    );
    const data = join(tmp, 'data');
    mkdirSync(data);
    const db = new Database(join(data, 'syncvault.db'));
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare("INSERT INTO settings VALUES ('auth_token', 'real')").run();
    db.close();
    process.env['HOME'] = home;
    process.env['USERPROFILE'] = home;
    process.env['SYNCVAULT_DATA_DIR'] = data;
    delete process.env['SYNCVAULT_TOKEN'];
    delete process.env['NODE_ENV'];
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('sends the service database token, never a dev sidecar file in the profile', async () => {
    const auth: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.pathname === '/auth/challenge') {
          const nonce = url.searchParams.get('nonce') ?? '';
          return Promise.resolve(
            new Response(JSON.stringify({ mac: challengeMac('real', nonce) }), { status: 200 }),
          );
        }
        const headers = new Headers(init?.headers);
        auth.push(headers.get('authorization') ?? '');
        return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
      }),
    );
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { createProgram } = await import('./cli.js');
    const program = createProgram();
    program.exitOverride();
    await program.parseAsync(['node', 'syncvault', 'list']);

    expect(auth).toEqual(['Bearer real']);
  });
});
