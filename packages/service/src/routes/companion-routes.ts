// ---------------------------------------------------------------------------
// SyncVault — Mobile Companion Web App Route
// Serves a responsive single-page HTML companion accessible from any browser
// on the local network. Reads from the /api/mobile/* endpoints.
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { buildManifest, buildServiceWorkerJs } from '../companion/index.js';

// ---------------------------------------------------------------------------
// HTML companion page
// ---------------------------------------------------------------------------

function buildCompanionHTML(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>SyncVault Companion</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    :root {
      --bg: #0d1f35;
      --surface: #12253e;
      --card: #1a3356;
      --accent: #4a9eff;
      --accent-dim: #1e4080;
      --text: #e8edf4;
      --text-muted: #7a9bc0;
      --success: #22c55e;
      --error: #ef4444;
      --border: #1e4080;
      --radius: 12px;
      --font: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
    }

    body {
      font-family: var(--font);
      background: var(--bg);
      color: var(--text);
      min-height: 100dvh;
    }

    header {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 16px 20px;
      display: flex;
      align-items: center;
      gap: 12px;
      position: sticky;
      top: 0;
      z-index: 10;
    }

    .logo {
      width: 32px; height: 32px;
      background: var(--accent);
      border-radius: 8px;
      display: flex; align-items: center; justify-content: center;
      font-weight: 700; font-size: 16px; color: #fff; flex-shrink: 0;
    }

    header h1 { font-size: 18px; font-weight: 600; flex: 1; }

    #status-dot {
      width: 10px; height: 10px; border-radius: 50%;
      background: var(--text-muted); flex-shrink: 0; transition: background 0.3s;
    }
    #status-dot.ok    { background: var(--success); }
    #status-dot.error { background: var(--error); }

    main {
      max-width: 480px; margin: 0 auto;
      padding: 20px 16px 32px;
      display: flex; flex-direction: column; gap: 20px;
    }

    section { display: flex; flex-direction: column; gap: 10px; }

    .section-title {
      font-size: 11px; font-weight: 600;
      letter-spacing: 0.08em; text-transform: uppercase; color: var(--text-muted);
    }

    .stat-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }

    .stat {
      background: var(--surface); border-radius: 8px; padding: 14px;
      display: flex; flex-direction: column; gap: 4px;
    }

    .stat-value { font-size: 28px; font-weight: 700; color: var(--accent); line-height: 1; }
    .stat-label { font-size: 11px; color: var(--text-muted); }

    .job-item {
      background: var(--card); border: 1px solid var(--border);
      border-radius: var(--radius); padding: 14px 16px;
      display: flex; align-items: center; gap: 12px;
    }

    .job-info { flex: 1; overflow: hidden; }

    .job-name {
      font-weight: 600; font-size: 14px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }

    .job-meta { font-size: 12px; color: var(--text-muted); margin-top: 2px; }

    .run-btn {
      background: var(--accent-dim); color: var(--accent);
      border: 1px solid var(--accent); border-radius: 8px;
      padding: 6px 14px; font-size: 13px; font-weight: 600;
      cursor: pointer; white-space: nowrap; flex-shrink: 0;
      transition: background 0.15s, opacity 0.15s;
    }
    .run-btn:hover { background: var(--accent); color: #fff; }
    .run-btn:disabled { opacity: 0.4; cursor: not-allowed; }

    .notif-item {
      display: flex; gap: 10px; align-items: flex-start;
      padding: 10px 0; border-bottom: 1px solid var(--border);
    }
    .notif-item:last-child { border-bottom: none; padding-bottom: 0; }

    .notif-dot {
      width: 8px; height: 8px; border-radius: 50%; margin-top: 5px; flex-shrink: 0;
      background: var(--text-muted);
    }
    .notif-dot.started  { background: var(--accent); }
    .notif-dot.finished { background: var(--success); }
    .notif-dot.error    { background: var(--error); }

    .notif-text { font-size: 13px; line-height: 1.4; }
    .notif-time { font-size: 11px; color: var(--text-muted); margin-top: 2px; }

    .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px; }

    .empty-msg { font-size: 13px; color: var(--text-muted); text-align: center; padding: 24px 0; }

    .refresh-btn {
      background: transparent; border: 1px solid var(--border);
      border-radius: 8px; color: var(--text-muted);
      padding: 6px 12px; font-size: 12px; cursor: pointer; align-self: flex-end;
      transition: border-color 0.15s, color 0.15s;
    }
    .refresh-btn:hover { border-color: var(--accent); color: var(--accent); }

    .uptime { font-size: 12px; color: var(--text-muted); text-align: right; }

    .toast {
      position: fixed; bottom: 24px; left: 50%;
      transform: translateX(-50%) translateY(80px);
      background: var(--card); border: 1px solid var(--border);
      border-radius: 8px; padding: 10px 18px; font-size: 13px;
      transition: transform 0.25s; z-index: 100; white-space: nowrap;
    }
    .toast.show    { transform: translateX(-50%) translateY(0); }
    .toast.success { border-color: var(--success); color: var(--success); }
    .toast.error   { border-color: var(--error); color: var(--error); }
  </style>
  <link rel="manifest" href="/companion/manifest.webmanifest">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="apple-mobile-web-app-title" content="SyncVault">
  <meta name="theme-color" content="#1a1a2e">
</head>
<body>
  <header>
    <div class="logo" aria-hidden="true">S</div>
    <h1>SyncVault Companion</h1>
    <div id="status-dot" role="status" aria-label="Service status indicator"></div>
  </header>

  <div id="install-banner" role="region" aria-label="Install app" style="display:none;background:var(--surface);border-bottom:1px solid var(--border);padding:10px 20px;align-items:center;gap:12px;flex-wrap:wrap;">
    <span style="flex:1;font-size:13px;">Install SyncVault Companion for quick access</span>
    <button id="install-btn" style="background:var(--accent);color:#fff;border:none;border-radius:8px;padding:6px 16px;font-size:13px;cursor:pointer;">Install</button>
    <button id="dismiss-btn" aria-label="Dismiss install banner" style="background:transparent;border:1px solid var(--border);border-radius:8px;padding:6px 10px;color:var(--text-muted);cursor:pointer;">&#10005;</button>
  </div>

  <main>
    <section aria-label="Service status">
      <div class="section-title">Status</div>
      <div class="stat-row">
        <div class="stat">
          <span class="stat-value" id="stat-total">—</span>
          <span class="stat-label">Total Jobs</span>
        </div>
        <div class="stat">
          <span class="stat-value" id="stat-active">—</span>
          <span class="stat-label">Active Now</span>
        </div>
      </div>
      <div class="uptime" id="uptime-text"></div>
    </section>

    <section aria-label="Jobs">
      <div class="section-title">Jobs</div>
      <div id="jobs-list"><div class="empty-msg">Loading…</div></div>
    </section>

    <section aria-label="Recent activity">
      <div class="section-title">Recent Activity</div>
      <div class="card" id="notif-list"><div class="empty-msg">Loading…</div></div>
      <button class="refresh-btn" id="refresh-btn" aria-label="Refresh all data">
        ↻ Refresh
      </button>
    </section>
  </main>

  <div class="toast" id="toast" role="alert" aria-live="polite"></div>

  <script>
    // XSS-safe helper — never use innerHTML with user data directly
    function esc(str) {
      const d = document.createElement('div');
      d.textContent = String(str ?? '');
      return d.innerHTML; // returns HTML-escaped version of textContent
    }

    function showToast(msg, type) {
      const el = document.getElementById('toast');
      el.textContent = msg; // safe: textContent, no HTML
      el.className = 'toast show ' + (type || '');
      clearTimeout(el._timer);
      el._timer = setTimeout(function() { el.className = 'toast'; }, 3000);
    }

    function fmt(ts) {
      if (!ts) return 'Never';
      return new Date(ts).toLocaleString(undefined, {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
      });
    }

    function fmtUptime(s) {
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
      return 'Uptime: ' + (h > 0 ? h + 'h ' : '') + m + 'm';
    }

    // Build a job list item using safe DOM construction (no innerHTML for user data)
    function buildJobItem(job) {
      const item = document.createElement('div');
      item.className = 'job-item';

      const info = document.createElement('div');
      info.className = 'job-info';

      const name = document.createElement('div');
      name.className = 'job-name';
      name.textContent = job.name; // safe: textContent

      const meta = document.createElement('div');
      meta.className = 'job-meta';
      meta.textContent = 'Last run: ' + fmt(job.lastRun); // safe: textContent

      info.appendChild(name);
      info.appendChild(meta);

      const btn = document.createElement('button');
      btn.className = 'run-btn';
      btn.textContent = 'Run'; // safe: textContent
      btn.setAttribute('aria-label', 'Run job ' + job.name); // job.name is user data but used as attribute value, not HTML
      btn.addEventListener('click', function() { runJob(job.id, btn); });

      item.appendChild(info);
      item.appendChild(btn);
      return item;
    }

    // Build a notification item using safe DOM construction
    function buildNotifItem(n) {
      const typeClass = { 'job:started': 'started', 'job:finished': 'finished', 'job:error': 'error' };
      const item = document.createElement('div');
      item.className = 'notif-item';

      const dot = document.createElement('div');
      dot.className = 'notif-dot ' + (typeClass[n.type] || '');
      dot.setAttribute('aria-hidden', 'true');

      const content = document.createElement('div');

      const text = document.createElement('div');
      text.className = 'notif-text';
      text.textContent = n.message; // safe: textContent

      const time = document.createElement('div');
      time.className = 'notif-time';
      time.textContent = fmt(n.timestamp); // safe: textContent

      content.appendChild(text);
      content.appendChild(time);

      item.appendChild(dot);
      item.appendChild(content);
      return item;
    }

    async function loadStatus() {
      try {
        const r = await fetch('/api/mobile/status');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const body = await r.json();
        const data = body.data;
        document.getElementById('stat-total').textContent = data.totalJobs;
        document.getElementById('stat-active').textContent = data.activeJobs;
        document.getElementById('uptime-text').textContent = fmtUptime(data.uptime);
        const dot = document.getElementById('status-dot');
        dot.className = 'ok';
        dot.setAttribute('aria-label', 'Service online');
      } catch {
        const dot = document.getElementById('status-dot');
        dot.className = 'error';
        dot.setAttribute('aria-label', 'Service unreachable');
        document.getElementById('stat-total').textContent = '—';
        document.getElementById('stat-active').textContent = '—';
      }
    }

    async function runJob(id, btn) {
      btn.disabled = true;
      btn.textContent = '…';
      try {
        const r = await fetch('/api/mobile/jobs/' + encodeURIComponent(id) + '/run', { method: 'POST' });
        if (r.ok) {
          showToast('Job started', 'success');
        } else {
          const b = await r.json();
          showToast((b.error || 'Failed to start job'), 'error');
        }
      } catch {
        showToast('Service unreachable', 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Run';
      }
    }

    async function loadJobs() {
      const container = document.getElementById('jobs-list');
      try {
        const r = await fetch('/api/mobile/jobs');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const body = await r.json();
        const data = body.data;
        container.replaceChildren(); // clear safely
        if (!data.length) {
          const msg = document.createElement('div');
          msg.className = 'empty-msg';
          msg.textContent = 'No jobs configured yet.';
          container.appendChild(msg);
          return;
        }
        data.forEach(function(job) {
          container.appendChild(buildJobItem(job));
        });
      } catch {
        container.replaceChildren();
        const msg = document.createElement('div');
        msg.className = 'empty-msg';
        msg.textContent = 'Could not load jobs.';
        container.appendChild(msg);
      }
    }

    async function loadNotifications() {
      const container = document.getElementById('notif-list');
      try {
        const r = await fetch('/api/mobile/notifications');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const body = await r.json();
        const data = body.data;
        container.replaceChildren(); // clear safely
        if (!data.length) {
          const msg = document.createElement('div');
          msg.className = 'empty-msg';
          msg.textContent = 'No recent activity.';
          container.appendChild(msg);
          return;
        }
        data.slice().reverse().slice(0, 20).forEach(function(n) {
          container.appendChild(buildNotifItem(n));
        });
      } catch {
        container.replaceChildren();
        const msg = document.createElement('div');
        msg.className = 'empty-msg';
        msg.textContent = 'Could not load activity.';
        container.appendChild(msg);
      }
    }

    function loadAll() {
      Promise.all([loadStatus(), loadJobs(), loadNotifications()]);
    }

    document.getElementById('refresh-btn').addEventListener('click', loadAll);

    // Initial load + auto-refresh every 30 s
    loadAll();
    setInterval(loadAll, 30000);

    // Service Worker registration
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/companion/sw.js').catch(function() {});
    }

    // PWA Install prompt
    var _deferredPrompt = null;
    var installBanner = document.getElementById('install-banner');
    window.addEventListener('beforeinstallprompt', function(e) {
      e.preventDefault();
      _deferredPrompt = e;
      if (installBanner) installBanner.style.display = 'flex';
    });
    document.getElementById('install-btn').addEventListener('click', function() {
      if (!_deferredPrompt) return;
      _deferredPrompt.prompt();
      _deferredPrompt.userChoice.then(function() {
        _deferredPrompt = null;
        if (installBanner) installBanner.style.display = 'none';
      });
    });
    document.getElementById('dismiss-btn').addEventListener('click', function() {
      if (installBanner) installBanner.style.display = 'none';
    });
  </script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function companionRoutes(app: FastifyInstance): void {
  const html = buildCompanionHTML();

  app.get('/companion', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .send(html);
  });

  // Web App Manifest
  app.get(
    '/companion/manifest.webmanifest',
    async (_request: FastifyRequest, reply: FastifyReply) => {
      return reply
        .header('Content-Type', 'application/manifest+json')
        .header('Cache-Control', 'public, max-age=3600')
        .send(buildManifest());
    },
  );

  // Service Worker
  app.get('/companion/sw.js', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply
      .header('Content-Type', 'application/javascript; charset=utf-8')
      .header('Service-Worker-Allowed', '/')
      .header('Cache-Control', 'no-cache')
      .send(buildServiceWorkerJs());
  });

  // Offline fallback page
  app.get('/companion/offline.html', async (_request: FastifyRequest, reply: FastifyReply) => {
    const offlineHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>SyncVault — Offline</title>
  <style>
    body { font-family: system-ui,sans-serif; background:#0d1f35; color:#e8edf4; display:flex; align-items:center; justify-content:center; min-height:100dvh; margin:0; }
    .container { text-align:center; padding:24px; }
    h1 { font-size:24px; margin-bottom:8px; }
    p { color:#7a9bc0; font-size:14px; }
  </style>
</head>
<body>
  <div class="container">
    <h1>You're offline</h1>
    <p>SyncVault Companion is not available without a network connection.</p>
  </div>
</body>
</html>`;
    return reply
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'public, max-age=86400')
      .send(offlineHtml);
  });
}
