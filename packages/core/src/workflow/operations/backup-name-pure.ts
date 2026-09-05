// ---------------------------------------------------------------------------
// SyncVault — Backup Name Templates (pure, browser-safe half)
// ---------------------------------------------------------------------------
// Everything in this file is pure and imports NOTHING from `node:*` — by
// construction, not by hoping a bundler tree-shakes it away. That property
// is what lets `packages/core/src/models/types.ts` (the module
// `packages/app/vite.config.ts` aliases `@syncvault/core` to for the
// Electron renderer bundle) re-export `assertValidNameTemplate` and
// `expandNameTemplate` directly, so the renderer's live Sicherung path
// preview uses the exact same expansion/validation the executor runs with —
// without ever risking pulling `node:path` into a browser bundle.
//
// The Node-dependent half (`resolveArtifactName`, which needs `node:path`
// to join paths) stays in the sibling `backup-name.ts`, which re-exports
// everything here so none of core's existing importers need to change.
//
// Nothing here silently repairs a bad template: a forbidden character is
// rejected, never substituted. A user who is shown one name and gets another
// cannot trust the tool.
// ---------------------------------------------------------------------------

import { SyncVaultError } from '../../models/errors.js';

/** Supported date tokens, longest-first so `%YYYY` wins over `%YY`. */
export const NAME_TOKENS = ['%YYYY', '%YY', '%MM', '%DD', '%HH', '%mm', '%ss'] as const;

const TOKEN_GLOBAL = /%(?:YYYY|YY|MM|DD|HH|mm|ss)/g;
const TOKEN_FIRST = /%(?:YYYY|YY|MM|DD|HH|mm|ss)/;

// Characters Windows forbids in a filename, plus C0 control characters.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/** Thrown when a name template could not produce a safe filename. */
export class InvalidNameTemplateError extends SyncVaultError {
  constructor(template: string, reason: string) {
    super(`Invalid backup name template "${template}": ${reason}`, 'INVALID_NAME_TEMPLATE', {
      template,
      reason,
    });
    this.name = 'InvalidNameTemplateError';
  }
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/** Expand the date tokens. Everything else stays literal. */
export function expandNameTemplate(template: string, at: Date): string {
  return template.replace(TOKEN_GLOBAL, (token) => {
    switch (token) {
      case '%YYYY':
        return pad(at.getFullYear(), 4);
      case '%YY':
        return pad(at.getFullYear() % 100);
      case '%MM':
        return pad(at.getMonth() + 1);
      case '%DD':
        return pad(at.getDate());
      case '%HH':
        return pad(at.getHours());
      case '%mm':
        return pad(at.getMinutes());
      case '%ss':
        return pad(at.getSeconds());
      default:
        return token;
    }
  });
}

/**
 * The literal part before the first token. This is what the retention guard
 * matches artifact basenames against, so it must never contain a token.
 */
export function nameTemplatePrefix(template: string): string {
  const match = TOKEN_FIRST.exec(template);
  return match ? template.slice(0, match.index) : template;
}

/** Throw unless `template` can only ever expand to a safe filename. */
export function assertValidNameTemplate(template: string): void {
  if (template.trim() === '') {
    throw new InvalidNameTemplateError(template, 'template is empty');
  }
  if (template !== template.trim()) {
    throw new InvalidNameTemplateError(template, 'leading or trailing whitespace');
  }
  if (template.endsWith('.')) {
    throw new InvalidNameTemplateError(template, 'trailing dot');
  }
  // Tokens themselves expand to digits only, so checking the literal remainder
  // is enough to know the expanded name is clean.
  const literal = template.replace(TOKEN_GLOBAL, '');
  if (FORBIDDEN_CHARS.test(literal)) {
    throw new InvalidNameTemplateError(template, 'contains a character forbidden in filenames');
  }
  // Windows resolves a reserved device name from the segment BEFORE the first
  // dot, with trailing spaces ignored: `CON`, `CON.bak` and `CON .bak.7z` are
  // all the console device, and creating any of them either fails or writes to
  // the device instead of to a file. The check used to be anchored on the
  // whole template, so `CON.bak` passed — and `createBackup` then appends its
  // own extension on top, making `CON.bak.7z`, which is still the device.
  //
  // Tokens keep working: `CON%DD` has no dot, so the segment is `CON%DD`,
  // which is not a device name, and it expands to `CON05`, which is not one
  // either.
  const firstSegment = (template.split('.')[0] ?? '').trimEnd();
  if (RESERVED_DEVICE.test(firstSegment)) {
    throw new InvalidNameTemplateError(template, 'reserved Windows device name');
  }
}
