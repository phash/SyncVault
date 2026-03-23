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
 * Initialise the file logger.
 * @param logDir  Absolute path to the log directory
 *                (e.g. `%APPDATA%\SyncVault\logs`)
 */
export function initFileLogger(logDir: string): winston.Logger {
  // Ensure directory exists
  mkdirSync(logDir, { recursive: true });

  const timestampFormat = winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' });
  const printFormat = winston.format.printf(({ timestamp, level, message, ...meta }) => {
    const metaStr = Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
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
