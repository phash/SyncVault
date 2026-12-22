// ---------------------------------------------------------------------------
// Error report session (0.11.2): what `report:collect|send|save` run.
// Since 0.12.1 `send` posts to the central MRD report intake (mrd-report-1).
// ---------------------------------------------------------------------------
// Main keeps the last collected items and the meta taken with them. `send`
// and `save` build the payload from that snapshot — the renderer names only
// the description, the reply address and which collected items to include,
// never any log text. Electron-free: the IPC layer injects `net.fetch`, the
// save dialog and the service client.
// ---------------------------------------------------------------------------

import {
  buildReportPayload,
  capReportItems,
  ReportInputError,
  type ReportItem,
  type ReportPayload,
  type SendResult,
} from './error-report.js';
import { sanitizeReportText } from './mrd-report/sanitize.js';
import {
  buildMrdReport,
  previewMrdReport,
  sendMrdReport,
  type MrdReport,
  type MrdReportContext,
} from './mrd-report/send.js';

export type ReportKind = 'bug' | 'feedback';

export interface ReportInput {
  description: string;
  contact?: string;
  includedIds: string[];
  kind: ReportKind;
}

/** Generous bounds: `buildReportPayload` enforces the real limits. */
const MAX_DESCRIPTION_INPUT = 10_000;
const MAX_CONTACT_INPUT = 1_000;
const MAX_IDS = 32;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The renderer's input, or null when its shape is wrong. Ids that were not
 * collected are dropped — the renderer can only pick from main's snapshot.
 */
export function parseReportInput(input: unknown, items: ReportItem[]): ReportInput | null {
  if (!isRecord(input)) return null;
  const { description, contact, includedIds, kind } = input;
  if (kind !== undefined && kind !== 'bug' && kind !== 'feedback') return null;
  if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_INPUT) return null;
  if (contact !== undefined && (typeof contact !== 'string' || contact.length > MAX_CONTACT_INPUT))
    return null;
  if (!Array.isArray(includedIds) || includedIds.length > MAX_IDS) return null;
  if (!includedIds.every((id): id is string => typeof id === 'string')) return null;
  const known = new Set(items.map((i) => i.id));
  return {
    description,
    ...(contact !== undefined ? { contact } : {}),
    includedIds: [...new Set(includedIds)].filter((id) => known.has(id)),
    kind: kind ?? 'bug',
  };
}

export interface ReportSessionDeps {
  collect: () => Promise<ReportItem[]>;
  meta: () => Record<string, string | number>;
  fetchImpl: typeof fetch;
  mrd: {
    /** The baked-in report key, or null: then nothing is sent. */
    credential: () => string | null;
    installId: () => Promise<string>;
    context: () => Omit<MrdReportContext, 'kind' | 'credential' | 'installId' | 'now'>;
    base: string;
    fallbackBase: string | null;
  };
  /** The save dialog: the chosen file, or null when cancelled. */
  chooseSaveFile: (defaultName: string) => Promise<string | null>;
  writeFile: (file: string, text: string) => Promise<void>;
  now?: () => Date;
}

/** `invalid`: the input failed validation (e.g. the reply address). */
export type SaveResult = { saved: true } | { saved: false; reason: 'cancelled' | 'invalid' };

export interface ReportSession {
  collect: () => Promise<ReportItem[]>;
  /** The text of every field `send` would post for this input; null: invalid input. */
  preview: (input: unknown) => Promise<string | null>;
  send: (input: unknown) => Promise<SendResult>;
  save: (input: unknown) => Promise<SaveResult>;
}

/** `syncvault-bericht-YYYY-MM-DD.json`, local date. */
export function reportFileName(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `syncvault-bericht-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.json`;
}

interface Snapshot {
  items: ReportItem[];
  meta: Record<string, string | number>;
  context: ReturnType<ReportSessionDeps['mrd']['context']>;
  now: Date;
}

interface BuiltPayload {
  payload: ReportPayload;
  kind: ReportKind;
  snap: Snapshot;
}

/** Identical inputs have one key; an input JSON cannot hold is never shared. */
function inputKey(input: unknown): string | null {
  try {
    return JSON.stringify(input) ?? null;
  } catch {
    return null;
  }
}

export function createReportSession(deps: ReportSessionDeps): ReportSession {
  let snapshot: Snapshot | null = null;
  let collects = 0;
  let snapshotOf = 0;
  /** Sends not answered yet, by input; `lastSend` is the newest of them. */
  const inFlight = new Map<string, Promise<SendResult>>();
  let lastSend: Promise<unknown> = Promise.resolve();

  async function collect(): Promise<ReportItem[]> {
    const nr = ++collects;
    // Meta, context and time of the preview are the ones that are sent.
    const taken = {
      meta: deps.meta(),
      context: deps.mrd.context(),
      now: deps.now?.() ?? new Date(),
    };
    // The protocol's cleaning (user names, IPs, secrets, e-mail) and the size
    // limits run HERE, once: the preview shows exactly the text that is sent.
    const items = capReportItems(
      (await deps.collect()).map((i) =>
        i.available ? { ...i, text: sanitizeReportText(i.text) } : i,
      ),
    );
    // A slow collect of a dialog closed since must not replace a newer one.
    if (nr > snapshotOf) {
      snapshotOf = nr;
      snapshot = { items, ...taken };
    }
    return items;
  }

  async function payloadFor(input: unknown): Promise<BuiltPayload | null> {
    if (snapshot === null) await collect();
    const snap = snapshot;
    if (snap === null) return null;
    const parsed = parseReportInput(input, snap.items);
    if (parsed === null) return null;
    try {
      const payload = buildReportPayload(
        snap.items,
        parsed.includedIds,
        parsed.description,
        parsed.contact,
        snap.meta,
      );
      return { payload, kind: parsed.kind, snap };
    } catch (err) {
      if (err instanceof ReportInputError) return null;
      throw err;
    }
  }

  async function reportOf(built: BuiltPayload, credential: string): Promise<MrdReport> {
    return buildMrdReport(built.payload, {
      ...built.snap.context,
      kind: built.kind,
      credential,
      installId: await deps.mrd.installId(),
      now: built.snap.now,
    });
  }

  async function preview(input: unknown): Promise<string | null> {
    // The key itself never reaches the renderer.
    const built = await payloadFor(input);
    return built === null ? null : previewMrdReport(await reportOf(built, ''));
  }

  function send(input: unknown): Promise<SendResult> {
    // One click = one request: the same report sent again while it is on its
    // way shares the answer. A different one is a report of its own and waits.
    const key = inputKey(input);
    const same = key === null ? undefined : inFlight.get(key);
    if (same !== undefined) return same;
    const before = lastSend;
    const run = (async (): Promise<SendResult> => {
      const built = await payloadFor(input);
      if (built === null) return { ok: false, reason: 'rejected' };
      const credential = deps.mrd.credential();
      if (credential === null) return { ok: false, reason: 'not-configured' };
      const report = await reportOf(built, credential);
      await before;
      return sendMrdReport(report, {
        fetchImpl: deps.fetchImpl,
        base: deps.mrd.base,
        fallbackBase: deps.mrd.fallbackBase,
      });
    })();
    if (key !== null) inFlight.set(key, run);
    const done = (): void => {
      if (key !== null) inFlight.delete(key);
    };
    lastSend = run.then(done, done);
    return run;
  }

  async function save(input: unknown): Promise<SaveResult> {
    const built = await payloadFor(input);
    if (built === null) return { saved: false, reason: 'invalid' };
    const file = await deps.chooseSaveFile(reportFileName(deps.now?.() ?? new Date()));
    if (file === null) return { saved: false, reason: 'cancelled' };
    // Checked as typed, saved cleaned — as `send` cleans it.
    const payload = {
      ...built.payload,
      description: sanitizeReportText(built.payload.description),
    };
    await deps.writeFile(file, JSON.stringify(payload, null, 2));
    return { saved: true };
  }

  return { collect, preview, send, save };
}

const SERVICE_REQUEST_TIMEOUT_MS = 10_000;

/**
 * GET against the local service for the report items. Nothing is asked
 * without a token for a VERIFIED link (`currentServiceToken`: the embedded
 * server's own token, or a paired client whose listener passed the HMAC
 * challenge) — so `/health` is read from the proven listener only, and, as
 * everywhere, `/health` is never sent the credential itself.
 */
export function createReportServiceGet(
  baseUrl: string,
  token: () => Promise<string | null>,
  fetchImpl: typeof fetch = fetch,
): (path: string) => Promise<unknown> {
  return async (path) => {
    const current = await token();
    if (current === null) throw new Error('no verified service link');
    const headers: Record<string, string> =
      path === '/health' ? {} : { Authorization: `Bearer ${current}` };
    const res = await fetchImpl(`${baseUrl}${path}`, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(SERVICE_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`service answered ${res.status}`);
    const body: unknown = await res.json();
    return body;
  };
}

export interface ReportMetaInput {
  version: string;
  platform: string;
  osRelease: string;
  arch: string;
  electron: string;
  /** The service link state (`auth-state.ts`). */
  link: string;
  locale: string;
  uptimeSec: number;
}

export function buildReportMeta(input: ReportMetaInput): Record<string, string | number> {
  return {
    version: input.version,
    platform: input.platform,
    osRelease: input.osRelease,
    arch: input.arch,
    electron: input.electron,
    // `paired` is the only verified service link; any other state is named as is.
    mode: input.link === 'embedded' ? 'app' : input.link === 'paired' ? 'service' : input.link,
    link: input.link,
    locale: input.locale,
    uptimeSec: Math.round(input.uptimeSec),
  };
}
