// ---------------------------------------------------------------------------
// SyncVault — loggers for long-lived main-process consumers (review #19)
// ---------------------------------------------------------------------------
// The auto-updater keeps the logger it is given for the whole process. It was
// handed `getFileLogger()` before the embedded server had created the file
// logger — a silent winston logger that swallowed every update failure (and
// in service mode the file logger never exists in this process at all).
// ---------------------------------------------------------------------------

import type { StructuredLogger } from '@syncvault/core';

/** A logger whose every call goes to whatever `get()` returns at that moment. */
export function lazyLogger(get: () => StructuredLogger): StructuredLogger {
  return {
    info: (msg, meta) => get().info(msg, meta),
    warn: (msg, meta) => get().warn(msg, meta),
    error: (msg, meta) => get().error(msg, meta),
  };
}

/**
 * Warnings and errors as single lines through `write` (service-error.log);
 * info is dropped. For a process without a file logger (service mode).
 */
export function lineLogger(write: (message: string, detail: string) => void): StructuredLogger {
  const line =
    (level: 'WARN' | 'ERROR') =>
    (msg: string, meta?: Record<string, unknown>): void =>
      write(`${level} ${msg}`, meta === undefined ? '' : JSON.stringify(meta));
  return { info: () => undefined, warn: line('WARN'), error: line('ERROR') };
}
