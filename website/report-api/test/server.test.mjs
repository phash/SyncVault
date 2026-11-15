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

test('a notifier that never resolves still answers 201 promptly', async () => {
  const s = await start({ notify: () => new Promise(() => {}) });
  const t = Date.now();
  assert.equal((await post(s.base, validReport())).status, 201);
  assert.ok(Date.now() - t < 2000);
  await s.close();
});

test('control characters in the description are refused', async () => {
  const s = await start();
  const bad = validReport({ description: 'abcdefghij\u001b]0;pwn\u0007' });
  assert.equal((await post(s.base, bad)).status, 400);
  await s.close();
});

test('streaming overflow without content-length gets a 413', async () => {
  const s = await start();
  const { request } = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    const req = request(
      s.base + '/api/report',
      { method: 'POST', headers: { 'content-type': 'application/json' } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    const chunk = Buffer.alloc(512 * 1024, 120);
    for (let i = 0; i < 7; i++) req.write(chunk);
    req.end();
  });
  assert.equal(status, 413);
  assert.deepEqual(fs.readdirSync(s.reportsDir), []);
  await s.close();
});

test('an id collision is retried with a new id', async () => {
  const dir = (await import('./helpers.mjs')).tmpDir();
  const ids = ['SV-20260101-AAAAAA', 'SV-20260101-AAAAAA', 'SV-20260101-BBBBBB'];
  let i = 0;
  const { createApp } = await import('../server.mjs');
  const http = await import('node:http');
  const day = new Date('2026-01-01T00:00:00Z');
  const app = createApp({ reportsDir: dir, now: () => day, newId: () => ids[Math.min(i++, 2)] });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const a = await (await post(base, validReport(), { 'x-forwarded-for': '8.8.8.1' })).json();
  const b = await (await post(base, validReport(), { 'x-forwarded-for': '8.8.8.2' })).json();
  assert.equal(a.id, 'SV-20260101-AAAAAA');
  assert.equal(b.id, 'SV-20260101-BBBBBB');
  await new Promise((r) => server.close(r));
});

test('client ip: rightmost public XFF entry, spoofed leftmost ignored', async () => {
  const { clientIp } = await import('../server.mjs');
  const req = (xff, remote = '172.18.0.9') => ({
    headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
    socket: { remoteAddress: remote },
  });
  assert.equal(clientIp(req('1.2.3.4, 172.18.0.5')), '1.2.3.4');
  assert.equal(clientIp(req('6.6.6.6, 1.2.3.4, 172.18.0.5')), '1.2.3.4');
  assert.equal(
    clientIp(
      req('10.0.0.1, 192.168.1.1, ::1, fe80::1, fd00::2, ::ffff:10.1.1.1, 169.254.1.1, 127.0.0.1'),
    ),
    '172.18.0.9',
  );
  assert.equal(clientIp(req(undefined)), '172.18.0.9');
  assert.equal(clientIp(req('2001:db8::1, fd00::2')), '2001:db8::1');
  assert.equal(clientIp(req('172.32.0.1')), '172.32.0.1');
});
