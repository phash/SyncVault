import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { validateReport } from './validate.mjs';
import { createRateLimiter } from './rate-limit.mjs';
import { newReportId } from './report-id.mjs';
import { storeReport, sweepOld } from './store.mjs';
import { createNotifier, createTransport } from './notify.mjs';

export const MAX_BODY = 3 * 1024 * 1024;
// Longer than the app's 30 s send timeout: 1 MB at 0.5 Mbit/s takes ~16 s.
export const BODY_TIMEOUT_MS = 45_000;
export const HEADERS_TIMEOUT_MS = 10_000;

function send(res, status, body, headers = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(data);
}

function isPrivate(ip) {
  let a = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) a = mapped[1];
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
  if (v4) {
    const [x, y] = [Number(v4[1]), Number(v4[2])];
    return (
      x === 10 ||
      x === 127 ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) ||
      (x === 169 && y === 254)
    );
  }
  if (a === '::1' || a === '::') return true;
  return /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
}

/**
 * The leftmost X-Forwarded-For entry is client-controlled. Our proxies append
 * the address they saw, so take the rightmost entry that is not a private,
 * loopback or link-local address; fall back to the socket address.
 */
export function applyTimeouts(server) {
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = BODY_TIMEOUT_MS;
}

export function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  const list = (Array.isArray(xff) ? xff.join(',') : (xff ?? ''))
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  for (let i = list.length - 1; i >= 0; i--) if (!isPrivate(list[i])) return list[i];
  return req.socket.remoteAddress || 'unknown';
}

/** Answers, then drops the connection once the response is flushed (destroying first can lose it). */
function sendAndClose(req, res, status, body) {
  send(res, status, body, { connection: 'close' });
  res.on('finish', () => req.destroy());
  setTimeout(() => req.destroy(), 2000).unref();
}

/** Reads the body, counting while streaming. Resolves a string, or { tooLarge } / { timeout }. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => finish({ timeout: true }), BODY_TIMEOUT_MS);
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        chunks.length = 0;
        finish({ tooLarge: true });
        return;
      }
      if (!done) chunks.push(c);
    });
    req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (e) => (done ? undefined : reject(e)));
  });
}

export function createApp({
  reportsDir,
  notify = async () => {},
  now = () => new Date(),
  limits = {},
  newId = newReportId,
} = {}) {
  const limiter = createRateLimiter({ ...limits, now: limits.now ?? (() => now().getTime()) });

  return async function handler(req, res) {
    try {
      const url = (req.url ?? '').split('?')[0];
      if (req.method === 'GET' && url === '/api/report/health') return send(res, 200, { ok: true });
      if (req.method !== 'POST' || url !== '/api/report')
        return send(res, 404, { error: 'not found' });

      const ct = String(req.headers['content-type'] ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (ct !== 'application/json') return send(res, 415, { error: 'unsupported media type' });

      // Counts invalid requests on purpose: it stops floods of unparsed 3 MB bodies.
      const rl = limiter.check(clientIp(req));
      if (!rl.ok)
        return send(
          res,
          429,
          { error: 'rate limited' },
          { 'retry-after': String(rl.retryAfterSec) },
        );

      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_BODY) {
        sendAndClose(req, res, 413, { error: 'too large' });
        return;
      }
      const raw = await readBody(req);
      if (typeof raw !== 'string') {
        if (raw.tooLarge) sendAndClose(req, res, 413, { error: 'too large' });
        else sendAndClose(req, res, 408, { error: 'timeout' });
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return send(res, 400, { error: 'invalid json' });
      }
      const v = validateReport(parsed);
      if (!v.ok) return send(res, 400, { error: 'invalid report' });

      const date = now();
      const header = req.headers['x-syncvault-version'];
      let id;
      let dir;
      for (let attempt = 0; ; attempt++) {
        id = newId(date);
        const stored = {
          ...v.value,
          id,
          receivedAt: date.toISOString(),
          appVersionHeader: typeof header === 'string' ? header.slice(0, 50) : null,
        };
        try {
          dir = storeReport(reportsDir, id, stored, date);
          break;
        } catch (e) {
          if (e?.code !== 'EEXIST' || attempt >= 2) throw e;
        }
      }

      // Answer first: SMTP can be slow and the app gives up after 30 s (a retry would duplicate).
      Promise.resolve()
        .then(() =>
          notify({
            id,
            version: v.value.meta.version ?? v.value.meta.appVersion ?? header,
            platform: v.value.meta.platform,
            mode: v.value.meta.mode,
            contact: v.value.contact,
            description: v.value.description,
            path: dir,
          }),
        )
        .catch((e) => console.error(`[notify] failed for ${id}: ${e?.message ?? e}`));
      return send(res, 201, { id });
    } catch (e) {
      console.error(`[report] ${e?.message ?? e}`);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
    }
  };
}

async function main() {
  const reportsDir = process.env.REPORTS_DIR ?? '/reports';
  const port = Number(process.env.PORT ?? 8080);
  const notify = createNotifier(
    process.env,
    process.env.SMTP_USER ? createTransport(process.env) : { sendMail: async () => {} },
  );
  const sweep = () => {
    try {
      const gone = sweepOld(reportsDir, 90);
      if (gone.length) console.log(`[sweep] removed ${gone.join(', ')}`);
    } catch (e) {
      console.error(`[sweep] ${e?.message ?? e}`);
    }
  };
  sweep();
  setInterval(sweep, 86400_000).unref();
  const server = http.createServer(createApp({ reportsDir, notify }));
  applyTimeouts(server);
  server.listen(port, '0.0.0.0', () => console.log(`report-api listening on :${port}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
