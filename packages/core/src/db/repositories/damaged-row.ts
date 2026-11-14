// ---------------------------------------------------------------------------
// SyncVault — rows whose JSON columns cannot be parsed (review 2026-11-12 #195)
// ---------------------------------------------------------------------------
// One job or Sicherung with text that is not JSON (a hand-edited database,
// content damage a restore's integrity check cannot see) made every list call
// throw: the engine did not start and no backup ran. A list now skips such a
// row and reports it — loudly, never silently — while a lookup by id throws a
// DamagedRecordError that names the column.
// ---------------------------------------------------------------------------

import { createConsoleLogger } from '../../logging/structured-logger.js';
import { DamagedRecordError } from '../../models/errors.js';

export interface DamagedRowInfo {
  table: string;
  id: string;
  name: string;
  column: string;
}

export interface DamagedRowOptions {
  /** Called once per damaged row and column for the life of the repository. */
  onDamagedRow?: (info: DamagedRowInfo) => void;
}

const fallbackLogger = createConsoleLogger('db');

/** The default report: an error line, so a skipped row is never silent. */
export function logDamagedRow(info: DamagedRowInfo): void {
  fallbackLogger.error('Damaged entry skipped: a column could not be read', { ...info });
}

/** JSON.parse that names the table, row and column when the text is not JSON. */
export function parseColumn(table: string, id: string, column: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new DamagedRecordError(table, id, column);
  }
}

/**
 * Map rows, leaving out the damaged ones. Each damaged row is reported once
 * per `seen` set (one per repository), so a list polled by the UI does not
 * repeat the same error line on every request.
 */
export function mapSkippingDamaged<R extends { id: string; name: string }, T>(
  rows: readonly R[],
  map: (row: R) => T,
  report: (info: DamagedRowInfo) => void,
  seen: Set<string>,
): T[] {
  const out: T[] = [];
  for (const row of rows) {
    try {
      out.push(map(row));
    } catch (err) {
      if (!(err instanceof DamagedRecordError)) throw err;
      const { table, column } = err;
      const key = `${table}:${row.id}:${column}`;
      if (!seen.has(key)) {
        seen.add(key);
        report({ table, id: row.id, name: row.name, column });
      }
    }
  }
  return out;
}
