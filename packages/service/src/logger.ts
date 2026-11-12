// ---------------------------------------------------------------------------
// SyncVault — Winston File Logger
// Writes app.log (all levels) + error.log (errors only) to the log directory
// with daily rotation (30 days retention).
// ---------------------------------------------------------------------------

import { mkdirSync } from 'node:fs';
import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';

let logger: winston.Logger | null = null;

/**
 * Render a log entry's meta object as JSON, with Errors spelled out.
 *
 * SVC-18 (review 2026-10-03): an Error's `message`, `code` and `stack` are
 * non-enumerable, so plain `JSON.stringify` wrote every `{ err }` the service
 * logs as `{"err":{}}` — the failure was recorded, its reason was not. The
 * replacer runs for nested values too, so `{ detail: { cause } }` is covered.
 * The stack only goes out at debug level: it carries absolute install paths
 * and turns one line per failure into twenty at the levels operators read.
 */
export function formatLogMeta(meta: Record<string, unknown>, level: string): string {
  if (Object.keys(meta).length === 0) return '';
  const withStack = level === 'debug';
  return JSON.stringify(meta, (_key, value: unknown) => {
    if (!(value instanceof Error)) return value;
    const out: Record<string, unknown> = { name: value.name, message: value.message };
    const code = (value as NodeJS.ErrnoException).code;
    if (code !== undefined) out['code'] = code;
    if (withStack && value.stack !== undefined) out['stack'] = value.stack;
    return out;
  });
}

/**
 * Initialise the file logger.
 * @param logDir  Absolute path to the log directory
 *                (e.g. `%APPDATA%\SyncVault\logs`)
 */
export function initFileLogger(logDir: string): winston.Logger {
  // Ensure directory exists
  mkdirSync(logDir, { recursive: true });

  const timestampFormat = winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' });
  const printFormat = winston.format.printf(({ timestamp, level, message, ...meta }) => {
    const formatted = formatLogMeta(meta, level);
    const metaStr = formatted === '' ? '' : ` ${formatted}`;
    return `[${timestamp as string}] ${level.toUpperCase().padEnd(5)} ${message as string}${metaStr}`;
  });

  logger = winston.createLogger({
    level: 'debug',
    format: winston.format.combine(timestampFormat, printFormat),
    transports: [
      // app-YYYY-MM-DD.log — all levels
      new DailyRotateFile({
        dirname: logDir,
        filename: 'app-%DATE%.log',
        datePattern: 'YYYY-MM-DD',
        maxFiles: '30d',
        level: 'debug',
      }),
      // error-YYYY-MM-DD.log — errors only
      new DailyRotateFile({
        dirname: logDir,
        filename: 'error-%DATE%.log',
        datePattern: 'YYYY-MM-DD',
        maxFiles: '30d',
        level: 'error',
      }),
    ],
  });

  return logger;
}

/**
 * Get the current file logger (or a no-op fallback if not initialised).
 */
export function getFileLogger(): winston.Logger {
  if (!logger) {
    // Return a silent logger so callers never need null-checks
    return winston.createLogger({ silent: true });
  }
  return logger;
}

/** The two methods of a Fastify logger the helpers below use. */
export interface RouteLog {
  error: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
}

/**
 * Log a server-side failure to the Fastify logger AND to the log file.
 *
 * The desktop app runs Fastify with `logger: false`, so `app.log` alone
 * writes nowhere there — every 500 and every trigger that failed left no
 * trace. The file logger is a silent no-op when no log directory was given.
 *
 * Pass ids, codes and the error only — never a request body or an object
 * that can carry credentials: the pino redact paths do not apply to the file.
 */
export function logRouteError(
  log: RouteLog,
  message: string,
  context: Record<string, unknown>,
): void {
  log.error(context, message);
  getFileLogger().error(message, context);
}

/** Like `logRouteError`, at warn level (app log only, not the error log). */
export function logRouteWarn(
  log: RouteLog,
  message: string,
  context: Record<string, unknown>,
): void {
  log.warn(context, message);
  getFileLogger().warn(message, context);
}
