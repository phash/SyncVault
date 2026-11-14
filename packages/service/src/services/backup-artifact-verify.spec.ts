// Review 2026-11-12 #98 layer 2: re-hash a recorded Sicherung archive and
// compare it with the SHA-256 the ledger stored when it was written.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { BackupArtifact } from '@syncvault/core';
import { verifyBackupArtifact } from './backup-artifact-verify.js';

const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

describe('verifyBackupArtifact (#98)', () => {
  let tmp: string;
  let dest: string;
  let roots: string[];

  function row(over: Partial<BackupArtifact> = {}): BackupArtifact {
    const file = path.join(dest, 'sich_2026-11-01.zip');
    return {
      id: 'a1',
      workflowId: 'wf1',
      runId: 'r1',
      path: file,
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: dest,
      size: 6,
      createdAt: 1,
      sha256: sha('abcdef'),
      ...over,
    };
  }

  const run = (r: BackupArtifact | null, signal = new AbortController().signal) =>
    verifyBackupArtifact(r, 'wf1', roots, signal);

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-verify-')));
    dest = path.join(tmp, 'dest');
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(dest, 'sich_2026-11-01.zip'), 'abcdef');
    roots = [tmp];
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Follow-up of #98: a destination that does not answer (a dead NAS) hung
  // the verify inside the process-wide gate of width 1 — every later Prüfen
  // queued behind it for good. The fs steps have a deadline now.
  describe('a destination that does not answer', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('a hanging lstat answers unreachable once the deadline passes', async () => {
      vi.spyOn(fs.promises, 'lstat').mockReturnValue(new Promise(() => undefined));
      const started = Date.now();
      const outcome = await verifyBackupArtifact(
        row(),
        'wf1',
        roots,
        new AbortController().signal,
        {
          deadlineMs: 50,
        },
      );
      expect(outcome).toEqual({ kind: 'refused', status: 503, code: 'unreachable' });
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('a hanging open answers unreachable, and a late handle is closed', async () => {
      let late: (h: { close: () => Promise<void> }) => void = () => undefined;
      const close = vi.fn(() => Promise.resolve());
      vi.spyOn(fs.promises, 'open').mockReturnValue(
        new Promise((resolve) => {
          late = resolve as never;
        }),
      );
      const outcome = await verifyBackupArtifact(
        row(),
        'wf1',
        roots,
        new AbortController().signal,
        {
          deadlineMs: 50,
        },
      );
      expect(outcome).toEqual({ kind: 'refused', status: 503, code: 'unreachable' });
      late({ close });
      await vi.waitFor(() => expect(close).toHaveBeenCalled());
    });
  });

  it('an intact archive matches', async () => {
    expect(await run(row())).toEqual({ kind: 'result', result: 'match' });
  });

  it('one flipped byte at the same size is a mismatch', async () => {
    fs.writeFileSync(row().path, 'abcdeX');
    expect(await run(row())).toEqual({ kind: 'result', result: 'mismatch' });
  });

  it('a truncated archive is a size mismatch, without reading it', async () => {
    fs.writeFileSync(row().path, 'abc');
    expect(await run(row())).toEqual({ kind: 'result', result: 'size-mismatch' });
  });

  it('a deleted archive is missing', async () => {
    fs.rmSync(row().path);
    expect(await run(row())).toEqual({ kind: 'result', result: 'missing' });
  });

  it('a folder where the archive was is missing, not hashed', async () => {
    fs.rmSync(row().path);
    fs.mkdirSync(row().path);
    expect(await run(row())).toEqual({ kind: 'result', result: 'missing' });
  });

  it('an upper-case ledger hash still matches', async () => {
    expect(await run(row({ sha256: sha('abcdef').toUpperCase() }))).toEqual({
      kind: 'result',
      result: 'match',
    });
  });

  it('no row, or a row of another workflow, is 404', async () => {
    expect(await run(null)).toMatchObject({ kind: 'refused', status: 404 });
    expect(await run(row({ workflowId: 'other' }))).toMatchObject({
      kind: 'refused',
      status: 404,
    });
  });

  it('a folder backup or a row without a hash is not verifiable (409)', async () => {
    expect(await run(row({ kind: 'directory' }))).toEqual({
      kind: 'refused',
      status: 409,
      code: 'not-verifiable',
    });
    expect(await run(row({ sha256: null }))).toEqual({
      kind: 'refused',
      status: 409,
      code: 'not-verifiable',
    });
  });

  it('a path outside the allowlist is refused (403 PATH_POLICY)', async () => {
    roots = [path.join(tmp, 'elsewhere')];
    expect(await run(row())).toEqual({ kind: 'refused', status: 403, code: 'PATH_POLICY' });
  });

  it('a path outside its recorded destination folder is refused', async () => {
    const outside = path.join(tmp, 'sich_stranger.zip');
    fs.writeFileSync(outside, 'abcdef');
    expect(await run(row({ path: outside }))).toEqual({
      kind: 'refused',
      status: 403,
      code: 'PATH_POLICY',
    });
  });

  it.skipIf(process.platform === 'win32')('a link at the recorded name is refused', async () => {
    const target = path.join(tmp, 'target.zip');
    fs.writeFileSync(target, 'abcdef');
    fs.rmSync(row().path);
    fs.symlinkSync(target, row().path);
    expect(await run(row())).toEqual({ kind: 'refused', status: 403, code: 'PATH_POLICY' });
  });

  it('a file whose name lacks the recorded prefix is not ours (409)', async () => {
    const stranger = path.join(dest, 'stranger.zip');
    fs.writeFileSync(stranger, 'abcdef');
    expect(await run(row({ path: stranger }))).toEqual({
      kind: 'refused',
      status: 409,
      code: 'not-our-artifact',
    });
  });

  it('stops reading when the client went away', async () => {
    const big = Buffer.alloc(8 * 1024 * 1024, 7);
    fs.writeFileSync(row().path, big);
    const ac = new AbortController();
    const pending = run(row({ size: big.length, sha256: sha(big) }), ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
