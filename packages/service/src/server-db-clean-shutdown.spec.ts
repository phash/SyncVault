// ---------------------------------------------------------------------------
// Follow-up of #99: the database start check (quick_check) reads every page
// synchronously — ~2.4 s cold on a 160 MB file. A clean close of the server
// records the file, so the next start of the unchanged file skips it.
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from './server.js';

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('clean shutdown marker', () => {
  it('a clean close records the database file; the next start consumes it', async () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-clean-shutdown-'));
    const dbPath = join(dir, 'syncvault.db');
    const marker = `${dbPath}.clean-shutdown`;

    const first = await createServer({ dbPath, enableAuth: false, logger: false });
    await first.ready();
    expect(existsSync(marker)).toBe(false);
    await first.close();
    expect(existsSync(marker)).toBe(true);

    const second = await createServer({ dbPath, enableAuth: false, logger: false });
    await second.ready();
    // Consumed at open: a crash from here on means a full check next time.
    expect(existsSync(marker)).toBe(false);
    await second.close();
  });
});
