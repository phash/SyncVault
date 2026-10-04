// ---------------------------------------------------------------------------
// SyncVault — Service API Mock for E2E Tests
// ---------------------------------------------------------------------------
// Uses page.addInitScript() to patch window.fetch in the renderer context.
// This is more reliable than page.route() in Electron because it intercepts
// at the JavaScript level before any React code executes.
// ---------------------------------------------------------------------------

import type { Page } from 'playwright';

// ---------------------------------------------------------------------------
// Mock state types (mirrored in the browser context via window.__mockDb)
// ---------------------------------------------------------------------------

export interface MockJob {
  id: string;
  name: string;
  description: string;
  type: string;
  source: { type: string; path: string };
  destination: { type: string; path: string };
  triggers: { type: string }[];
  filters: Record<string, unknown>;
  options: Record<string, unknown>;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// The fetch-mock script injected via addInitScript
// ---------------------------------------------------------------------------

export const FETCH_MOCK_SCRIPT = /* js */ `
(() => {
  if (window.__mockFetchInstalled) return;
  window.__mockFetchInstalled = true;
  window.__mockDb = { jobs: [], workflows: [], runs: [], aiReplies: [] };

  const _orig = window.fetch.bind(window);

  window.fetch = async function mockFetch(url, init) {
    const urlStr = String(url);
    if (!urlStr.includes('127.0.0.1:7432')) return _orig(url, init);

    const method = ((init && init.method) || 'GET').toUpperCase();
    let pathname = '';
    try { pathname = new URL(urlStr).pathname; } catch { pathname = urlStr; }

    const db = window.__mockDb;

    function json(data, status) {
      return new Response(JSON.stringify(data), {
        status: status || 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // ── Jobs ───────────────────────────────────────────────────────────
    if (pathname === '/api/jobs') {
      if (method === 'GET') return json(db.jobs);
      if (method === 'POST') {
        var body = JSON.parse((init && init.body) || '{}');
        var job = Object.assign({ id: 'job-' + Date.now(), enabled: true, createdAt: Date.now(), updatedAt: Date.now() }, body);
        db.jobs.push(job);
        return json(job, 201);
      }
    }
    if (pathname.startsWith('/api/jobs/')) {
      var id = pathname.split('/api/jobs/')[1];
      if (method === 'GET') {
        var found = db.jobs.find(function(j) { return j.id === id; });
        return found ? json(found) : json({ error: 'Not found' }, 404);
      }
      if (method === 'DELETE') {
        db.jobs = db.jobs.filter(function(j) { return j.id !== id; });
        return new Response('', { status: 204 });
      }
      if (method === 'PUT' || method === 'PATCH') {
        var patch = JSON.parse((init && init.body) || '{}');
        var idx = db.jobs.findIndex(function(j) { return j.id === id; });
        if (idx >= 0) {
          db.jobs[idx] = Object.assign({}, db.jobs[idx], patch, { updatedAt: Date.now() });
          return json(db.jobs[idx]);
        }
        return json({ error: 'Not found' }, 404);
      }
    }

    // ── Runs ────────────────────────────────────────────────────────────
    if (pathname.startsWith('/api/runs')) return json(db.runs);

    // ── Undo history (list endpoint answers an array) ────────────────────
    if (pathname === '/api/undo' && method === 'GET') return json([]);

    // ── Workflows ────────────────────────────────────────────────────────
    if (pathname === '/api/workflows') return json(db.workflows);

    // ── Settings ─────────────────────────────────────────────────────────
    if (pathname.startsWith('/api/settings')) return json({});

    // ── Dashboard ────────────────────────────────────────────────────────
    if (pathname.startsWith('/api/dashboard')) {
      return json({ totalJobs: 0, runningJobs: 0, recentRuns: [] });
    }

    // ── AI: status ───────────────────────────────────────────────────────
    if (pathname === '/api/ai/ollama/status' || pathname === '/api/ai/status') {
      return json({
        running: true, models: ['phi3:mini'],
        backend: 'ollama', ollamaModel: 'phi3:mini',
        configured: true,
        anthropicKeySet: false, openaiKeySet: false,
        mistralKeySet: false, geminiKeySet: false, customUrl: null
      });
    }

    // ── AI: chat ─────────────────────────────────────────────────────────
    if (pathname === '/api/ai/provider/chat' || pathname === '/api/ai/chat') {
      var reply = (db.aiReplies.length > 0)
        ? db.aiReplies.shift()
        : 'Ich kann dir helfen, einen Backup-Job zu erstellen.';
      return json({ reply: reply });
    }

    // ── AI: pull ─────────────────────────────────────────────────────────
    if (pathname.startsWith('/api/ai/ollama/pull')) {
      return json({ pullId: 'mock-pull-1', done: true, percent: 100, status: 'success' });
    }

    // ── Catch-all ────────────────────────────────────────────────────────
    console.warn('[mock] Unhandled fetch:', method, urlStr);
    return json({});
  };
})();
`;

// ---------------------------------------------------------------------------
// Helpers: control mock state from test context via page.evaluate()
// ---------------------------------------------------------------------------

/** Reset the in-page mock DB between tests. */
export async function resetMockDb(page: Page): Promise<void> {
  await page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__mockDb = { jobs: [], workflows: [], runs: [], aiReplies: [] };
  });
}

/** Queue a mock AI reply (consumed FIFO on next /api/ai/provider/chat call). */
export async function queueAiReply(page: Page, reply: string): Promise<void> {
  await page.evaluate((r: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__mockDb.aiReplies.push(r);
  }, reply);
}

/** Read jobs from the in-page mock DB (for assertions). */
export async function getMockJobs(page: Page): Promise<MockJob[]> {
  return page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (window as any).__mockDb.jobs as MockJob[];
  });
}
