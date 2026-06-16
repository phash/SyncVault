#!/usr/bin/env node
// ---------------------------------------------------------------------------
// One-off: create the "entwickelte Bilder" sync job against the running
// installed SyncVault v0.3.0. Reads the auth token directly from the
// production settings DB, seeds the FilePathPolicy allowlist so D: and W:
// pass, then POSTs a new job with a FileWatcher trigger.
// ---------------------------------------------------------------------------

import Database from 'better-sqlite3';
import { homedir } from 'node:os';
import path from 'node:path';

const DB_PATH = path.join(homedir(), 'AppData', 'Roaming', '@syncvault', 'app', 'syncvault.db');
const BASE_URL = 'http://localhost:7432';
const SOURCE = 'D:\\entwickelte Bilder';
const DEST = 'W:\\entwickelte bilder';

function readAuthToken() {
  const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  const row = db.prepare("SELECT value FROM settings WHERE key = 'auth_token'").get();
  db.close();
  if (!row) throw new Error('auth_token not found in settings');
  return row.value;
}

async function req(method, pathPart, token, body) {
  const res = await fetch(`${BASE_URL}${pathPart}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

async function waitForHealth(token, retries = 40) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Service not reachable on ${BASE_URL} after ${retries * 0.5}s`);
}

async function main() {
  const token = readAuthToken();
  console.log(`[1/5] auth token read from settings DB: ${token.slice(0, 8)}…`);

  console.log(`[2/5] waiting for ${BASE_URL}/health …`);
  await waitForHealth(token);
  console.log('      service is up');

  console.log('[3/5] GET /api/settings/allowed-roots');
  const getRoots = await req('GET', '/api/settings/allowed-roots', token);
  if (getRoots.status !== 200) {
    throw new Error(`GET allowed-roots failed: ${getRoots.status} ${JSON.stringify(getRoots.body)}`);
  }
  const existing = getRoots.body?.data ?? [];
  console.log(`      existing roots: ${JSON.stringify(existing)}`);

  const merged = Array.from(new Set([...existing, SOURCE, DEST]));
  console.log(`[4/5] PUT /api/settings/allowed-roots with merged roots (${merged.length} total)`);
  const putRoots = await req('PUT', '/api/settings/allowed-roots', token, { roots: merged });
  if (putRoots.status !== 204) {
    throw new Error(`PUT allowed-roots failed: ${putRoots.status} ${JSON.stringify(putRoots.body)}`);
  }
  console.log('      allowlist seeded');

  console.log('[5/5] POST /api/jobs');
  const jobPayload = {
    name: 'Entwickelte Bilder → Tanne6',
    description:
      'Backup von D:\\entwickelte Bilder auf die Netzwerkfreigabe W:\\entwickelte bilder (Tanne6). FileWatcher-Trigger: auf jede Dateiänderung (30 s Debounce) wird der Backup-Lauf gestartet.',
    type: 'backup',
    source: { type: 'local', path: SOURCE },
    destination: { type: 'local', path: DEST },
    triggers: [{ type: 'file-watcher', debounceMs: 30000 }],
    filters: {},
    options: {
      conflictStrategy: 'newer-wins',
      retryCount: 2,
      retryDelayMs: 5000,
      versionBackup: false,
      deleteOrphans: false,
    },
    enabled: true,
  };
  const postJob = await req('POST', '/api/jobs', token, jobPayload);
  if (postJob.status !== 201 && postJob.status !== 200) {
    throw new Error(`POST /api/jobs failed: ${postJob.status} ${JSON.stringify(postJob.body)}`);
  }
  const job = postJob.body?.data;
  console.log(`      job created: ${job?.id} (${job?.name})`);
  console.log(`\nSUCCESS. The job should now be visible in the running SyncVault on the Jobs page.`);
}

main().catch((err) => {
  console.error('\nFAILED:', err.message);
  process.exit(1);
});
