// ---------------------------------------------------------------------------
// SyncVault — the Verlauf CSV opens readable in Excel (review 2026-11-12 #120)
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest';
import type { Run } from '@syncvault/core';
import { RunStatus } from '@syncvault/core';
import i18n from '../i18n/index.js';
import { buildRunsCsv, csvSeparatorFor } from './runs-csv.js';

function run(over: Partial<Run>): Run {
  return {
    id: 'r1',
    jobId: 'job-1',
    kind: 'job',
    status: RunStatus.Success,
    startedAt: 1_760_000_000_000,
    finishedAt: 1_760_000_723_000,
    filesScanned: 10,
    filesCopied: 4,
    filesDeleted: 1,
    filesSkipped: 5,
    bytesTotal: 1_572_864,
    errorMessage: null,
    remainingPlan: null,
    throughputBytes: null,
    ...over,
  };
}

describe('buildRunsCsv (#120)', () => {
  const t = i18n.getFixedT('de');
  const names = new Map([['job-1', 'Büro']]);

  it('starts with a BOM, uses CRLF and the given separator', () => {
    const csv = buildRunsCsv([run({})], names, t, ';');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');
    const header = csv.slice(1).split('\r\n')[0] ?? '';
    expect(header.split(';').length).toBeGreaterThan(5);
    expect(header).toContain('"Status"');
    expect(header).toContain('"Gestartet"');
  });

  it('writes the status in words, the job name verbatim and a readable size beside the bytes', () => {
    const csv = buildRunsCsv([run({ status: RunStatus.Warning })], names, t, ';');
    const row = csv.split('\r\n')[1] ?? '';
    expect(row).toContain('"Warnung"');
    expect(row).not.toContain('"warning"');
    expect(row).toContain('"Büro"');
    expect(row).toContain('"1572864"');
    expect(row).toMatch(/"1[.,]5 MB"/);
    expect(row).toContain('"12 min 3 s"');
  });

  it('defuses a cell Excel would read as a formula', () => {
    const csv = buildRunsCsv(
      [run({ errorMessage: '=HYPERLINK("x")', jobId: 'job-2' })],
      new Map([['job-2', '+Fotos']]),
      t,
      ';',
    );
    const row = csv.split('\r\n')[1] ?? '';
    expect(row).toContain(`"'=HYPERLINK(""x"")"`);
    expect(row).toContain(`"'+Fotos"`);
  });

  it('picks ";" where the decimal mark is a comma, else ","', () => {
    expect(csvSeparatorFor('de')).toBe(';');
    expect(csvSeparatorFor('fr')).toBe(';');
    expect(csvSeparatorFor('en')).toBe(',');
  });
});
