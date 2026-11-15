import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { validateReport } from './validate.mjs';
import { createRateLimiter } from './rate-limit.mjs';
import { newReportId } from './report-id.mjs';
import { storeReport, sweepOld } from './store.mjs';
import { createNotifier, createTransport } from './notify.mjs';

export const MAX_BODY = 3 * 1024 * 1024;
const BODY_TIMEOUT_MS = 10_000;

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

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
  return first || req.socket.remoteAddress || 'unknown';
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
        send(res, 413, { error: 'too large' }, { connection: 'close' });
        req.destroy();
        return;
      }
      const raw = await readBody(req);
      if (typeof raw !== 'string') {
        if (raw.tooLarge) {
          send(res, 413, { error: 'too large' }, { connection: 'close' });
          req.destroy();
        } else {
          send(res, 408, { error: 'timeout' }, { connection: 'close' });
          req.destroy();
        }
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
      const id = newReportId(date);
      const header = req.headers['x-syncvault-version'];
      const stored = {
        ...v.value,
        id,
        receivedAt: date.toISOString(),
        appVersionHeader: typeof header === 'string' ? header.slice(0, 50) : null,
      };
      const dir = storeReport(reportsDir, id, stored, date);

      try {
        await notify({
          id,
          version: v.value.meta.version ?? v.value.meta.appVersion ?? header,
          platform: v.value.meta.platform,
          mode: v.value.meta.mode,
          contact: v.value.contact,
          description: v.value.description,
          path: dir,
        });
      } catch (e) {
        console.error(`[notify] failed for ${id}: ${e?.message ?? e}`);
      }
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
  server.headersTimeout = 10_000;
  server.requestTimeout = BODY_TIMEOUT_MS;
  server.listen(port, '0.0.0.0', () => console.log(`report-api listening on :${port}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
