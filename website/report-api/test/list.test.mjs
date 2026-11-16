import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir } from './helpers.mjs';

test('report-list.sh strips control characters from every printed field', () => {
  const reports = tmpDir();
  const bin = tmpDir();
  const id = 'SV-20261115-ABCDEF';
  const d = path.join(reports, '2026-11-15', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(
    path.join(d, 'report.json'),
    JSON.stringify({
      description: 'erste \u001b]0;pwn\u0007Zeile\u009b\nzweite',
      meta: { version: '1.\u001b[2J' },
    }),
  );
  // Fake docker: runs the node snippet locally with /reports/ pointing at the temp dir.
  fs.writeFileSync(
    path.join(bin, 'docker'),
    '#!/bin/sh\nshift 3\nshift 2\nCODE=$(printf "%s" "$1" | sed "s|/reports/|$REPORTS/|g")\nexec node -e "$CODE"\n',
    { mode: 0o755 },
  );
  const out = execFileSync('sh', [path.resolve('report-list.sh'), reports], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, REPORTS: reports },
    encoding: 'utf8',
  });
  assert.ok(out.includes(id));
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(out));
  assert.ok(out.includes('erste ?]0;pwn?Zeile?'));
  assert.ok(out.includes('1.?[2J'));
});
