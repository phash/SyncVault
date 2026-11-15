// The receiver's validator (`website/report-api/validate.mjs`) is the contract:
// everything `buildReportPayload` produces from realistic input must pass it.
import { describe, it, expect } from 'vitest';
import { validateReport } from '../../../../website/report-api/validate.mjs';
import { buildReportPayload, PAYLOAD_MAX_BYTES, type ReportItem } from './error-report.js';

const IDS = ['meta', 'app-log', 'setup-log', 'service-health', 'recent-runs', 'service-log'];
const meta = { version: '0.11.2', platform: 'win32', mode: 'app', uptimeSec: 42 };

function items(text = 'zeile 1\nzeile 2'): ReportItem[] {
  return IDS.map((id) => ({ id, title: `Titel ${id}`, available: true, text, truncated: false }));
}

function ok(payload: unknown): void {
  const r = validateReport(payload);
  expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
}

describe('buildReportPayload -> receiver validateReport', () => {
  const desc = 'Das Update bricht ab.';

  it('all six item ids', () => ok(buildReportPayload(items(), IDS, desc, undefined, meta)));

  it('description with CRLF, ESC and form feed', () =>
    ok(
      buildReportPayload(
        items(),
        IDS,
        'Zeile eins\r\n\u001b[31mrot\u001b[0m\fSeite\u000bzwei',
        undefined,
        meta,
      ),
    ));

  it.each([
    ['omitted', undefined],
    ['empty', ''],
    ['valid', 'me@example.org'],
  ])('contact %s', (_n, contact) => ok(buildReportPayload(items(), IDS, desc, contact, meta)));

  it('numeric meta values', () =>
    ok(buildReportPayload(items(), IDS, desc, undefined, { uptimeSec: 12, n: 1.5 })));

  it('control characters in titles and meta strings', () => {
    const its = items().map((i) => ({ ...i, title: `T\u001bx${i.id}` }));
    ok(buildReportPayload(its, IDS, desc, undefined, { k: 'a\u0000b' }));
  });

  it('a payload hitting the 2 MB trim', () => {
    const big = 'x'.repeat(190 * 1024 - 1) + '\n';
    const p = buildReportPayload(items(big.repeat(1)), IDS, desc, undefined, meta);
    const huge = items('line of log text\n'.repeat(12_000));
    const q = buildReportPayload(
      huge.concat(huge.map((i) => ({ ...i, id: `${i.id}-b` }))).slice(0, 10),
      huge.concat(huge.map((i) => ({ ...i, id: `${i.id}-b` }))).map((i) => i.id),
      desc,
      undefined,
      meta,
    );
    ok(p);
    ok(q);
    expect(Buffer.byteLength(JSON.stringify(q))).toBeLessThanOrEqual(PAYLOAD_MAX_BYTES);
  });
});
