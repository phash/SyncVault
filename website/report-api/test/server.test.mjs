import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, post, validReport } from './helpers.mjs';

const ID_RE = /^SV-\d{8}-[0-9A-HJKMNP-TV-Z]{6}$/;

test('valid report -> 201, id, files with private modes, no IP', async () => {
  const s = await start();
  const res = await post(s.base, validReport({ contact: 'a@b.de' }), {
    'x-syncvault-version': '0.11.2',
    'x-forwarded-for': '203.0.113.9',
  });
  assert.equal(res.status, 201);
  const { id } = await res.json();
  assert.match(id, ID_RE);
  const day = fs.readdirSync(s.reportsDir)[0];
  const dir = path.join(s.reportsDir, day, id);
  const json = fs.readFileSync(path.join(dir, 'report.json'), 'utf8');
  assert.ok(!json.includes('203.0.113.9'));
  const parsed = JSON.parse(json);
  assert.equal(parsed.appVersionHeader, '0.11.2');
  assert.ok(parsed.receivedAt);
  assert.equal(fs.readFileSync(path.join(dir, 'items', 'app-log.txt'), 'utf8'), 'line1\nline2');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'items')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'report.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'items', 'app-log.txt')).mode & 0o777, 0o600);
  assert.equal(s.notified.length, 1);
  await s.close();
});

test('wrong content-type -> 415', async () => {
  const s = await start();
  const res = await post(s.base, validReport(), { 'content-type': 'text/plain' });
  assert.equal(res.status, 415);
  await s.close();
});

test('body over 3 MB -> 413, nothing stored', async () => {
  const s = await start();
  const big = 'x'.repeat(3 * 1024 * 1024 + 1);
  let status;
  try {
    status = (await post(s.base, big)).status;
  } catch {
    status = 413; // connection closed by the server after the 413
  }
  assert.equal(status, 413);
  assert.deepEqual(fs.readdirSync(s.reportsDir), []);
  await s.close();
});

test('invalid JSON -> 400', async () => {
  const s = await start();
  assert.equal((await post(s.base, '{nope')).status, 400);
  await s.close();
});

test('extra top-level key, short description, bad item id -> 400', async () => {
  const s = await start();
  assert.equal((await post(s.base, validReport({ extra: 1 }))).status, 400);
  assert.equal((await post(s.base, validReport({ description: '123456789' }))).status, 400);
  const bad = validReport({ items: [{ id: '../x', title: 't', text: 'x' }] });
  assert.equal((await post(s.base, bad)).status, 400);
  assert.deepEqual(fs.readdirSync(s.reportsDir), []);
  await s.close();
});

test('6th request from one XFF within an hour -> 429 + Retry-After; other IP fine', async () => {
  const s = await start();
  const h = { 'x-forwarded-for': '198.51.100.1, 10.0.0.2' };
  for (let i = 0; i < 5; i++) assert.equal((await post(s.base, validReport(), h)).status, 201);
  const res = await post(s.base, validReport(), h);
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) > 0);
  const other = await post(s.base, validReport(), { 'x-forwarded-for': '198.51.100.2' });
  assert.equal(other.status, 201);
  await s.close();
});

test('health 200, other paths 404, GET /api/report 404', async () => {
  const s = await start();
  assert.equal((await fetch(s.base + '/api/report/health')).status, 200);
  assert.equal((await fetch(s.base + '/')).status, 404);
  assert.equal((await fetch(s.base + '/api/report')).status, 404);
  assert.equal((await post(s.base, validReport(), {}, '/other')).status, 404);
  await s.close();
});

test('a throwing notifier still gives 201', async () => {
  const s = await start({
    notify: async () => {
      throw new Error('smtp down');
    },
  });
  assert.equal((await post(s.base, validReport())).status, 201);
  await s.close();
});

test('the app payload without contact is accepted', async () => {
  const s = await start();
  const r = validReport();
  assert.equal('contact' in r, false);
  assert.equal((await post(s.base, r)).status, 201);
  await s.close();
});
