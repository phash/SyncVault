// ---------------------------------------------------------------------------
// Review 2026-11-12 #16: libraries only a mail or an AI custom-provider call
// needs are loaded when that happens, not at every start.
// ---------------------------------------------------------------------------
// The desktop app imports the service (server.ts and everything it imports)
// inside its measured start-up phase. nodemailer (~2 MB) and undici
// (~1.8 MB) are only needed to send a mail or to call a custom AI provider —
// with a static value import they were read from app.asar on every cold
// start, SMTP and AI unconfigured or not. `import type` is fine: it is erased.
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = __dirname;
const LAZY = ['nodemailer', 'undici'];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') && !/\.(spec|test)\.ts$/.test(entry.name) ? [full] : [];
  });
}

describe('libraries loaded on demand (#16)', () => {
  it('no service source imports nodemailer or undici as a value at the top level', () => {
    const offenders: string[] = [];
    const statement = /^\s*import\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"]/gms;
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(statement)) {
        const spec = match[1] ?? '';
        if (LAZY.some((lib) => spec === lib || spec.startsWith(`${lib}/`))) {
          offenders.push(`${relative(SRC, file)}: ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
