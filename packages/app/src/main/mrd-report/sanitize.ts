// ---------------------------------------------------------------------------
// mrd-report-1 text cleaning (`sanitize_report_text` / `find_patient_data`).
// ---------------------------------------------------------------------------
// The rules are not written here: they come from the protocol's vector file
// (a copy of pzweb `docs/protocols/mrd-report-1/sanitize-vectors.json`). This
// is a port of the reference `conformance/port.js`; sanitize.spec.ts runs
// every case of the file. When pzweb ships new vectors, copy the file over
// and run the spec.
// ---------------------------------------------------------------------------
import vectors from './sanitize-vectors.json';

interface Rule {
  name: string;
  category: string;
  flags: string[];
  pattern: string;
  replacement: string;
  condition?: string;
  patient_value_group?: number;
}

interface CompiledRule extends Rule {
  re: RegExp;
}

type Match = (string | undefined)[];

const PATIENT_TOKEN = '<patient>';

const utf8len = (s: string): number => Buffer.byteLength(s, 'utf8');
const num = (s: string | undefined): number => Number(s ?? '');

const CONDITIONS: Record<string, (m: Match) => boolean> = {
  ipv4_octets: (m) => {
    const p = (m[0] ?? '').split('.');
    return p.length === 4 && p.every((x) => x.length >= 1 && x.length <= 3 && Number(x) <= 255);
  },
  contains_digit: (m) => /[0-9]/.test(m[0] ?? ''),
  upper_lower_digit: (m) => {
    const s = m[0] ?? '';
    return /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s);
  },
  gdt_length: (m) => {
    const v = m[4] ?? '';
    const base = num(m[2]) - 7;
    return [0, 1, 2].includes(base - [...v].length) || [0, 1, 2].includes(base - utf8len(v));
  },
  gdt_length_prefix: (m) => {
    const v = m[4] ?? '';
    const d = num(m[2]) - 7;
    return d >= 6 && d - 2 <= Math.max(v.length, utf8len(v));
  },
};

const RULES: CompiledRule[] = (vectors.rules as Rule[]).map((r) => ({
  ...r,
  re: new RegExp(r.pattern, 'gu' + r.flags.join('')),
}));

// Step 0: complete ANSI sequences (CSI, OSC) removed, leftovers become a
// blank, CRLF / CR become LF, U+00A0 becomes a space.
// eslint-disable-next-line no-control-regex -- matching escape sequences is the point
const ANSI = /\x1b\[[0-9;:?]{0,64}[ -/]{0,8}[@-~]|\x1b\][^\x07\x1b\n\r]{0,256}(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex -- see above
const ANSI_REST = /\x1b\[[0-9;:?]*[ -/]*[@-~]?|\x1b/g;
// eslint-disable-next-line no-control-regex -- see above
const ESC_HEAD = /\x1b(?:\[[0-9;:?]*[ -/]*)?/g;

const lines = (t: string): string =>
  t
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ');
const normalize = (t: string): string => lines(t.replace(ANSI, '').replace(ANSI_REST, ' '));

const holds = (r: Rule, m: Match): boolean =>
  r.condition === undefined || (CONDITIONS[r.condition]?.(m) ?? false);

/** Trailing blanks trimmed with a loop: `[ \t]+$` is quadratic in V8. */
function trimEnd(s: string): string {
  let e = s.length;
  while (e > 0 && (s[e - 1] === ' ' || s[e - 1] === '\t')) e--;
  return s.slice(0, e);
}

const valueOf = (r: Rule, m: Match): string =>
  r.patient_value_group === undefined ? '' : trimEnd(m[r.patient_value_group] ?? '');

function apply(r: CompiledRule, t: string, hits: Set<string> | null): string {
  return t.replace(r.re, (...args: unknown[]) => {
    // replace() passes match, groups…, offset, whole string (no named groups here).
    const m = args.slice(0, args.length - 2) as Match;
    if (!holds(r, m)) return m[0] ?? '';
    if (hits !== null && r.patient_value_group !== undefined && valueOf(r, m) !== PATIENT_TOKEN)
      hits.add(r.category);
    return r.replacement.replace(/\{(\d)\}/g, (_x, n: string) => m[Number(n)] ?? '');
  });
}

function sanitizeWith(text: string, hits: Set<string> | null): string {
  let t = normalize(text);
  for (let pass = 0; pass < 4; pass++) {
    let next = t;
    for (const r of RULES) next = apply(r, next, hits);
    if (next === t) break;
    t = next;
  }
  return t;
}

/** The protocol's cleaning: e-mail, IP, secrets, user names, patient data. Idempotent. */
export function sanitizeReportText(text: string): string {
  return sanitizeWith(text, null);
}

/** Categories (`gdt`, `dicom`, `patient`) the raw text contains. */
export function findPatientData(text: string): string[] {
  const hits = new Set<string>();
  const raws = text.includes('\x1b')
    ? [normalize(text), lines(text.replace(ANSI_REST, ' ')), lines(text.replace(ESC_HEAD, ' '))]
    : [normalize(text)];
  for (const raw of raws) {
    for (const r of RULES) {
      if (r.patient_value_group === undefined) continue;
      for (const m of raw.matchAll(r.re)) {
        if (holds(r, m) && valueOf(r, m) !== PATIENT_TOKEN) {
          hits.add(r.category);
          break;
        }
      }
    }
  }
  sanitizeWith(text, hits);
  return ['gdt', 'dicom', 'patient'].filter((c) => hits.has(c));
}
