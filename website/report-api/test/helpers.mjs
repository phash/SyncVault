import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.mjs';

export function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'svreport-'));
}

export function validReport(over = {}) {
  return {
    schema: 1,
    description: 'Der Sync bricht nach zehn Minuten ab.',
    meta: { version: '0.11.2', platform: 'win32', mode: 'embedded' },
    items: [{ id: 'app-log', title: 'App-Log', text: 'line1\nline2' }],
    ...over,
  };
}

export async function start(opts = {}) {
  const reportsDir = opts.reportsDir ?? tmpDir();
  const notified = [];
  const app = createApp({
    reportsDir,
    notify: opts.notify ?? (async (s) => void notified.push(s)),
    now: opts.now,
    limits: opts.limits,
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, reportsDir, notified, close: () => new Promise((r) => server.close(r)) };
}

export function post(base, body, headers = {}, p = '/api/report') {
  return fetch(base + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
