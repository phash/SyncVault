// ---------------------------------------------------------------------------
// Review 2026-11-12 #160: every `net stop` (update, reconfigure, `service
// stop`) ran the "beim Herunterfahren" jobs and cut them off after 13 s — a
// half-updated destination recorded as Cancelled, although the machine was
// not shutting down. A stop SyncVault itself asks for leaves a marker first.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  consumePlannedStopMarker,
  PLANNED_STOP_MARKER,
  writePlannedStopMarker,
} from './planned-stop.js';

describe('planned-stop marker (#160)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sv-planned-stop-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('a fresh marker marks the stop as planned, once', () => {
    writePlannedStopMarker(dir);
    expect(consumePlannedStopMarker(dir)).toBe(true);
    expect(existsSync(join(dir, PLANNED_STOP_MARKER))).toBe(false);
    expect(consumePlannedStopMarker(dir)).toBe(false);
  });

  it('a stale marker is removed and does not suppress a real shutdown', () => {
    writePlannedStopMarker(dir);
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(join(dir, PLANNED_STOP_MARKER), old, old);
    expect(consumePlannedStopMarker(dir)).toBe(false);
    expect(existsSync(join(dir, PLANNED_STOP_MARKER))).toBe(false);
  });

  it('never writes through a link planted at the name', () => {
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'keep');
    symlinkSync(victim, join(dir, PLANNED_STOP_MARKER));
    writePlannedStopMarker(dir);
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    expect(consumePlannedStopMarker(dir)).toBe(true);
  });

  it('does not count a link as a marker', () => {
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'keep');
    symlinkSync(victim, join(dir, PLANNED_STOP_MARKER));
    expect(consumePlannedStopMarker(dir)).toBe(false);
    expect(readFileSync(victim, 'utf8')).toBe('keep');
  });
});
