import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateReport } from '../validate.mjs';
import { createRateLimiter } from '../rate-limit.mjs';
import { newReportId } from '../report-id.mjs';
import { storeReport, sweepOld } from '../store.mjs';
import { createNotifier } from '../notify.mjs';
import { tmpDir, validReport } from './helpers.mjs';

test('validator limits', () => {
  assert.equal(validateReport(validReport()).ok, true);
  assert.equal(validateReport(validReport({ schema: 2 })).ok, false);
  assert.equal(validateReport(validReport({ description: 'x'.repeat(5001) })).ok, false);
  assert.equal(validateReport(validReport({ contact: 'not-mail' })).ok, false);
  assert.equal(validateReport(validReport({ contact: 'a@b.de' })).ok, true);
  assert.equal(validateReport(validReport({ meta: { a: true } })).ok, false);
  assert.equal(validateReport(validReport({ meta: { a: 'x'.repeat(501) } })).ok, false);
  const many = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}`, 'v']));
  assert.equal(validateReport(validReport({ meta: many })).ok, false);
  const it = (n) => ({ id: `i${n}`, title: 't', text: 'x' });
  assert.equal(
    validateReport(validReport({ items: Array.from({ length: 11 }, (_, i) => it(i)) })).ok,
    false,
  );
  assert.equal(
    validateReport(validReport({ items: [{ id: 'a', title: 'x'.repeat(101), text: '' }] })).ok,
    false,
  );
  assert.equal(
    validateReport(
      validReport({ items: [{ id: 'a', title: 't', text: 'x'.repeat(1024 * 1024 + 1) }] }),
    ).ok,
    false,
  );
  assert.equal(
    validateReport(validReport({ items: [{ id: 'a', title: 't', text: 'x', z: 1 }] })).ok,
    false,
  );
  assert.equal(validateReport(null).ok, false);
  assert.equal(validateReport([]).ok, false);
});

test('duplicate item ids are refused', () => {
  const i = { id: 'a', title: 't', text: 'x' };
  assert.equal(validateReport(validReport({ items: [i, i] })).ok, false);
});

test('rate limiter hour/day/global', () => {
  let t = 0;
  const rl = createRateLimiter({ perHour: 5, perDay: 20, globalPerDay: 200, now: () => t });
  for (let i = 0; i < 5; i++) assert.equal(rl.check('1.1.1.1').ok, true);
  const r = rl.check('1.1.1.1');
  assert.equal(r.ok, false);
  assert.ok(r.retryAfterSec > 0 && r.retryAfterSec <= 3600);
  t = 3600_001;
  assert.equal(rl.check('1.1.1.1').ok, true);
  const g = createRateLimiter({ perHour: 5, perDay: 20, globalPerDay: 3, now: () => 0 });
  assert.equal(g.check('a').ok, true);
  assert.equal(g.check('b').ok, true);
  assert.equal(g.check('c').ok, true);
  assert.equal(g.check('d').ok, false);
});

test('report id format', () => {
  const id = newReportId(new Date('2026-11-15T10:00:00Z'));
  assert.match(id, /^SV-20261115-[0-9A-HJKMNP-TV-Z]{6}$/);
  assert.notEqual(id, newReportId(new Date('2026-11-15T10:00:00Z')));
});

test('storeReport returns the report dir', () => {
  const dir = tmpDir();
  const p = storeReport(dir, 'SV-20261115-ABCDEF', validReport(), new Date('2026-11-15T10:00:00Z'));
  assert.equal(p, path.join(dir, '2026-11-15', 'SV-20261115-ABCDEF'));
  assert.ok(fs.existsSync(path.join(p, 'report.json')));
});

test('sweepOld removes only day dirs older than 90 days', () => {
  const dir = tmpDir();
  const now = new Date('2026-11-15T12:00:00Z');
  for (const d of ['2026-08-15', '2026-08-17', '2026-11-01', 'not-a-day']) {
    fs.mkdirSync(path.join(dir, d, 'x'), { recursive: true });
  }
  const old = new Date(now.getTime() - 91 * 86400_000).toISOString().slice(0, 10);
  fs.mkdirSync(path.join(dir, old, 'x'), { recursive: true });
  sweepOld(dir, 90, now);
  const left = fs.readdirSync(dir).sort();
  assert.ok(!left.includes(old));
  assert.ok(!left.includes('2026-08-15'));
  assert.deepEqual(left, ['2026-08-17', '2026-11-01', 'not-a-day']);
});

function summary(over = {}) {
  return {
    id: 'SV-20261115-ABCDEF',
    version: '0.11.2',
    platform: 'win32',
    mode: 'embedded',
    description: 'GEHEIMER TEXT',
    path: '/reports/x',
    ...over,
  };
}
const ENV = {
  SMTP_USER: 'u',
  SMTP_PASS: 'p',
  SMTP_FROM: 'f@example.invalid',
  REPORT_NOTIFY_TO: 't@example.invalid',
};

test('notifier: fixed subject, bad version -> ?, body capped, no description in subject', async () => {
  const sent = [];
  const n = createNotifier(ENV, { sendMail: async (m) => void sent.push(m) });
  await n(summary());
  await n(summary({ version: '1.0; rm -rf', description: 'y'.repeat(2000) }));
  assert.equal(sent[0].subject, 'SyncVault-Bericht SV-20261115-ABCDEF (0.11.2)');
  assert.ok(!sent[0].subject.includes('GEHEIMER'));
  assert.equal(sent[1].subject, 'SyncVault-Bericht SV-20261115-ABCDEF (?)');
  assert.ok(sent[1].text.includes('y'.repeat(1000)));
  assert.ok(!sent[1].text.includes('y'.repeat(1001)));
  assert.equal(sent[0].to, 't@example.invalid');
});

test('notifier: capped at 50/day, skipped without SMTP env', async () => {
  let t = 0;
  const sent = [];
  const n = createNotifier(ENV, { sendMail: async (m) => void sent.push(m) }, () => t);
  for (let i = 0; i < 55; i++) await n(summary());
  assert.equal(sent.length, 50);
  t = 86400_001;
  await n(summary());
  assert.equal(sent.length, 51);
  const none = createNotifier({}, { sendMail: async () => assert.fail('sent') });
  await none(summary());
});

test('validator: control chars refused in description/contact/meta/title, kept in item text', () => {
  const bad = '\u001b[31m';
  assert.equal(validateReport(validReport({ description: 'abcdefghij' + bad })).ok, false);
  assert.equal(validateReport(validReport({ description: 'abcdefghij\nzeile\t2\r\n' })).ok, true);
  assert.equal(validateReport(validReport({ contact: 'a@b.de' + '\u0000' })).ok, false);
  assert.equal(validateReport(validReport({ meta: { version: '1' + bad } })).ok, false);
  assert.equal(validateReport(validReport({ meta: { ['k' + bad]: 'v' } })).ok, false);
  assert.equal(
    validateReport(validReport({ items: [{ id: 'a', title: 'x' + bad, text: '' }] })).ok,
    false,
  );
  assert.equal(
    validateReport(validReport({ items: [{ id: 'a', title: 't', text: 'log ' + bad }] })).ok,
    true,
  );
});

test('storeReport refuses to overwrite an existing id (EEXIST)', () => {
  const dir = tmpDir();
  const d = new Date('2026-11-15T10:00:00Z');
  storeReport(dir, 'SV-20261115-ABCDEF', validReport(), d);
  assert.throws(() => storeReport(dir, 'SV-20261115-ABCDEF', validReport(), d), { code: 'EEXIST' });
});

test('transport timeouts are 5 s', async () => {
  const { createTransport } = await import('../notify.mjs');
  const t = createTransport({ SMTP_USER: 'u', SMTP_PASS: 'p' });
  assert.equal(t.options.connectionTimeout, 5000);
  assert.equal(t.options.greetingTimeout, 5000);
  assert.equal(t.options.socketTimeout, 5000);
});

test('body and request timeouts outlast the app 30 s send timeout (45 s)', async () => {
  const { applyTimeouts, BODY_TIMEOUT_MS } = await import('../server.mjs');
  assert.equal(BODY_TIMEOUT_MS, 45_000);
  const server = { headersTimeout: 0, requestTimeout: 0 };
  applyTimeouts(server);
  assert.equal(server.requestTimeout, 45_000);
  assert.ok(server.headersTimeout > 0 && server.headersTimeout < server.requestTimeout);
});
