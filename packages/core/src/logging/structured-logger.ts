// ---------------------------------------------------------------------------
// SyncVault — Structured logger interface shared across core modules
// ---------------------------------------------------------------------------
// Core cannot take a hard dependency on Winston (layering rule — packages/core
// must remain usable by non-service consumers like the CLI and tests), so
// every core module that wants to log routes through this minimal interface.
// A `winston.Logger` instance from packages/service satisfies it structurally,
// as does any test double that provides the three methods.
//
// Originally introduced for SftpAdapter under CODE-C5. Extracted to a shared
// module under CODE-C2 so file-path-policy, workflow executors, and future
// core modules can all inject the same shape.
// ---------------------------------------------------------------------------

/**
 * Minimal structural logger interface — subset of both `winston.Logger` and
 * a console-shaped logger. Methods accept an optional meta object to avoid
 * forcing callers to stringify structured fields.
 */
export interface StructuredLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

/**
 * Creates a console-backed `StructuredLogger` as a fallback for callers that
 * did not inject a real Winston logger. Production code paths (embedded
 * service, CLI, Windows Service) should always inject the real logger via
 * `getFileLogger()` — this helper is for tests, early-boot code paths, and
 * modules that are optional to wire.
 *
 * The `prefix` is prepended to every message in brackets for grep-ability
 * (e.g. `[file-path-policy] warn: ...`).
 */
export function createConsoleLogger(prefix: string): StructuredLogger {
  const tag = `[${prefix}]`;
  return {
    info(msg: string, meta?: Record<string, unknown>): void {
      // eslint-disable-next-line no-console -- info is allowed for prefixed fallback logger
      if (meta) console.info(`${tag} ${msg}`, meta);
      // eslint-disable-next-line no-console
      else console.info(`${tag} ${msg}`);
    },
    warn(msg: string, meta?: Record<string, unknown>): void {
      if (meta) console.warn(`${tag} ${msg}`, meta);
      else console.warn(`${tag} ${msg}`);
    },
    error(msg: string, meta?: Record<string, unknown>): void {
      if (meta) console.error(`${tag} ${msg}`, meta);
      else console.error(`${tag} ${msg}`);
    },
  };
}
