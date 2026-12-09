// ---------------------------------------------------------------------------
// Field feedback 2026-12 (WP4): `syncvault import --help` shows a file that
// really imports.
// ---------------------------------------------------------------------------
// The import format was documented nowhere; the field learned the required
// fields from the source. The help now carries a minimal example. This spec
// takes the example out of the REAL help output and sends every job through
// the real `POST /api/jobs` — the same body `importJobs` posts — so the help
// can never drift from the create schema.

import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createProgram } from './cli.js';
import { createTestServer } from '../test-helpers.js';

function importHelpText(): string {
  const program = createProgram();
  const importCmd = program.commands.find((c) => c.name() === 'import');
  if (importCmd === undefined) throw new Error('no import command');
  let out = '';
  importCmd.configureOutput({
    writeOut: (s) => {
      out += s;
    },
    writeErr: (s) => {
      out += s;
    },
  });
  importCmd.outputHelp();
  return out;
}

/** The example file: from the first line that is exactly `{` to the next `}`. */
function exampleFromHelp(help: string): unknown {
  const lines = help.split('\n');
  const start = lines.indexOf('{');
  const end = lines.indexOf('}', start);
  if (start < 0 || end < 0) throw new Error(`no example in help:\n${help}`);
  return JSON.parse(lines.slice(start, end + 1).join('\n'));
}

describe('syncvault import --help (field feedback 2026-12, WP4)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('shows an example file in the format importJobs reads', () => {
    const example = exampleFromHelp(importHelpText());
    expect(example).toMatchObject({ formatVersion: 1, workflows: [] });
    expect(Array.isArray((example as { jobs: unknown }).jobs)).toBe(true);
    expect((example as { jobs: unknown[] }).jobs).toHaveLength(1);
  });

  it('every example job is accepted by the real POST /api/jobs', async () => {
    const example = exampleFromHelp(importHelpText()) as { jobs: Record<string, unknown>[] };
    app = await createTestServer();
    for (const job of example.jobs) {
      const res = await app.inject({ method: 'POST', url: '/api/jobs', payload: job });
      expect(res.statusCode, res.body).toBe(201);
      const created = res.json<{ data: Record<string, unknown> }>().data;
      expect(created).toMatchObject({
        name: job['name'],
        triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
      });
    }
  });

  it('names the fields the server fills in itself', () => {
    const help = importHelpText();
    expect(help).toContain('--allow-duplicates');
    expect(help).toMatch(/id, createdAt and updatedAt/);
  });
});

// Field feedback 2026-12 (WP9): `SyncVault.exe` is a GUI binary — started
// from PowerShell with ELECTRON_RUN_AS_NODE its output is lost. The root help
// names the command that works, and why.
describe('syncvault --help names syncvault.cmd (WP9)', () => {
  it('says to run syncvault.cmd, not SyncVault.exe, and how to get it on PATH', () => {
    const program = createProgram();
    let out = '';
    program.configureOutput({
      writeOut: (s) => {
        out += s;
      },
      writeErr: (s) => {
        out += s;
      },
    });
    program.outputHelp();
    expect(out).toContain('syncvault.cmd');
    expect(out).toMatch(/SyncVault\.exe[^\n]*GUI/);
    expect(out).toMatch(/PATH/);
  });
});
