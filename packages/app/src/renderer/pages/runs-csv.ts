// ---------------------------------------------------------------------------
// SyncVault — the Verlauf as a CSV file that opens readable in Excel
// ---------------------------------------------------------------------------
// Review 2026-11-12 #120: the export used ',' (German Excel splits on ';'),
// no BOM (Excel read UTF-8 as cp1252: "BÃ¼ro"), English headers and raw
// status tokens. Now: the UI language's list separator, a BOM, CRLF, the
// headers and statuses in the UI language, a readable size beside the bytes,
// and a cell that would start a formula is defused with a leading quote.
// ---------------------------------------------------------------------------

import type { TFunction } from 'i18next';
import type { Run } from '@syncvault/core';
import { formatBytes, formatDate, formatRunDuration } from '../utils/format.js';
import { runStatusLabelKey } from '../utils/run-status.js';

/** ';' where the language writes a decimal comma (Excel's list separator), else ','. */
export function csvSeparatorFor(language: string): string {
  return new Intl.NumberFormat(language).format(1.5).includes(',') ? ';' : ',';
}

/** Characters that make Excel read a cell as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

function cell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function buildRunsCsv(
  runs: readonly Run[],
  names: ReadonlyMap<string, string>,
  t: TFunction,
  separator: string,
): string {
  const headers = [
    t('logs.runId'),
    t('logs.job'),
    t('logs.status'),
    t('logs.startedAt'),
    t('logs.finishedAt'),
    t('logs.duration'),
    t('logs.filesScanned'),
    t('logs.filesCopied'),
    t('logs.filesDeleted'),
    t('logs.filesSkipped'),
    t('logs.csvBytes'),
    t('logs.bytesTotal'),
    t('logs.errorMessage'),
  ];
  const rows = runs.map((r) => [
    r.id,
    names.get(r.jobId) ?? r.jobId,
    t(runStatusLabelKey(r.status)),
    formatDate(r.startedAt),
    formatDate(r.finishedAt),
    r.finishedAt === null ? '' : formatRunDuration(r.finishedAt - r.startedAt),
    String(r.filesScanned),
    String(r.filesCopied),
    String(r.filesDeleted),
    String(r.filesSkipped),
    String(r.bytesTotal),
    formatBytes(r.bytesTotal),
    r.errorMessage ?? '',
  ]);
  const lines = [headers, ...rows].map((row) => row.map(cell).join(separator));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
