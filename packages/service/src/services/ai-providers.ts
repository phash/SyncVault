// ---------------------------------------------------------------------------
// SyncVault — AI Provider Abstraction
// ---------------------------------------------------------------------------
// Unified interface for all supported LLM backends:
//   ollama      — local Ollama instance
//   anthropic   — Anthropic Claude API
//   openai      — OpenAI API
//   mistral     — Mistral AI API
//   gemini      — Google Gemini (via OpenAI-compatible endpoint)
//   custom      — Any OpenAI-compatible endpoint
// ---------------------------------------------------------------------------

import type { Dispatcher } from 'undici';
import { assertFetchOk, readCappedText } from './fetch-guard.js';

/**
 * Review 2026-11-12 #110: how long one chat request may take, body included
 * (the same as Ollama). The old 10 s cut off larger and self-hosted models
 * mid-answer; Anthropic calls had no limit at all.
 */
export const AI_CHAT_TIMEOUT_MS = 120_000;
/** A key / endpoint test ("Verbindung testen") answers sooner or fails. */
export const AI_TEST_TIMEOUT_MS = 15_000;
/**
 * Review 2026-11-12 #178: the largest provider answer read. A chat answer is
 * a few KB; a body past this is a broken or hostile endpoint and is refused
 * instead of being buffered in the process that runs the syncs.
 */
export const AI_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface AiCallOptions {
  /** Defaults to {@link AI_CHAT_TIMEOUT_MS}. */
  timeoutMs?: number;
}

export type AiProviderType = 'ollama' | 'anthropic' | 'openai' | 'mistral' | 'gemini' | 'custom';

export const AI_PROVIDER_TYPES: AiProviderType[] = [
  'ollama',
  'anthropic',
  'openai',
  'mistral',
  'gemini',
  'custom',
];

export interface AiChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

/** Base URLs for cloud providers */
export const PROVIDER_BASE_URLS: Partial<Record<AiProviderType, string>> = {
  openai: 'https://api.openai.com/v1',
  mistral: 'https://api.mistral.ai/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
};

/** Suggested default models per provider */
export const PROVIDER_DEFAULT_MODELS: Partial<Record<AiProviderType, string>> = {
  anthropic: 'claude-haiku-4-5-20251001',
  openai: 'gpt-4o-mini',
  mistral: 'mistral-small-latest',
  gemini: 'gemini-2.0-flash',
  ollama: 'phi3:mini',
  custom: '',
};

/** Available Anthropic models */
export const ANTHROPIC_MODELS = [
  'claude-haiku-4-5-20251001',
  'claude-sonnet-4-6',
  'claude-opus-4-6',
] as const;

/** SyncVault system prompt injected into all provider requests */
export const SYNCVAULT_SYSTEM_PROMPT = [
  'You are a helpful assistant embedded in SyncVault, a Windows desktop file backup and synchronization application.',
  '',
  '## App Pages',
  '- Dashboard: overview of all jobs, recent activity, status cards',
  '- Jobs: list of configured backup/sync jobs with start/edit/delete',
  '- Pipeline Editor: visual node-based editor to build workflows (drag & drop)',
  '- Verlauf (History): run logs with timestamps, status, per-file details',
  '- Einstellungen (Settings): AI provider config, language (DE/EN), notifications, service port',
  '- FotoSync: EXIF-based photo organizer — reads date/camera from EXIF, sorts into folders (e.g. YYYY/MM)',
  '- Hilfe (Help): in-app user manual with screenshots',
  '',
  '## Job Types',
  '- Backup: one-way copy from source to destination (keeps originals)',
  '- Einweg-Sync (one-way sync): mirror source → destination, deletes removed files',
  '- Bidirektional (two-way sync): merge changes in both directions',
  '',
  '## Workflow Steps (Pipeline Nodes)',
  '- source: starting folder (local path or remote)',
  '- filter: include/exclude files by pattern (glob), size, date',
  '- copy: copy files to destination',
  '- move: move files to destination (removes from source)',
  '- delete: remove files from a location',
  '- delete-condition: conditional deletion (e.g. older than X days)',
  '- pack: compress files (ZIP)',
  '- wait: pause execution for a duration',
  '- destination: target folder (local path or remote adapter)',
  '',
  '## Not available as pipeline steps (common user questions)',
  '- encryption: not yet implemented as a pipeline step — do not propose `encrypt` in pipelines.',
  '- version backup: there is no versioning option — for dated copies suggest a Sicherung (backup + retention steps).',
  '- file comparison: the sync engine handles diff internally; there is no `compare` step.',
  '- email: configure email notifications on the Job, not inside the pipeline.',
  '',
  '## Trigger Types',
  '- schedule: cron-based schedule (e.g. daily at 02:00)',
  '- file-watcher: react to file changes in a folder (chokidar)',
  '- file-added: trigger when a new file appears',
  '- file-deleted: trigger when a file is removed',
  '- system-start: trigger on Windows startup',
  '- manual: user clicks "Start" in the UI',
  '',
  '## Storage Adapters',
  '- Local: local filesystem paths (the only adapter wired into the sync engine)',
  '- Remote targets (FTP, SFTP, cloud storage) are not supported for jobs;',
  '  do NOT suggest jobs with them as source or destination — the API will reject them.',
  '',
  '## Edge Conditions (Pipeline)',
  '- always: always follow this edge',
  '- on-success: follow only if previous step succeeded',
  '- on-failure: follow only if previous step failed',
  '',
  '## Additional Features',
  '- Backup verification: SHA-256 hash comparison',
  '- FotoSync: EXIF date/camera detection, automatic folder organization',
  '- Email notifications: SMTP-based alerts on job completion or failure',
  '- VSS (Volume Shadow Copy): infrastructure exists; may not yet be invoked by running jobs.',
  '',
  '## Instructions',
  '- Answer in the same language the user writes in (German or English).',
  '- Keep answers concise and focused on SyncVault features.',
  '- When suggesting a job configuration, describe the pipeline steps clearly.',
  '- If unsure, ask clarifying questions rather than guessing.',
].join('\n');

// ---------------------------------------------------------------------------
// OpenAI-compatible chat (OpenAI / Mistral / Gemini / Custom)
// ---------------------------------------------------------------------------

/**
 * Chat via any OpenAI-compatible REST endpoint.
 * Covers OpenAI, Mistral, Gemini (v1beta/openai), and self-hosted LLMs.
 */
export async function openAiCompatibleChat(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: AiChatMessage[],
  dispatcher?: Dispatcher,
  opts: AiCallOptions = {},
): Promise<string> {
  const chatMessages = [
    { role: 'system' as const, content: SYNCVAULT_SYSTEM_PROMPT },
    ...messages.filter((m) => m.role !== 'system'),
  ];

  const url = `${baseUrl}/chat/completions`;
  const init = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model, messages: chatMessages }),
    // SEC-C3: block public→private redirect bypass; enforce request timeout
    redirect: 'error' as const,
    signal: AbortSignal.timeout(opts.timeoutMs ?? AI_CHAT_TIMEOUT_MS),
  };

  // SSRF-REBIND: for the custom provider the caller passes a `dispatcher`
  // pinned (by url-safety.createPinnedDispatcher) to the addresses already
  // validated as public, so the connection cannot be rebound to a private
  // address between validation and connect.
  //
  // Review 2026-11-12 #39: that Agent comes from our undici@8 dependency and
  // must only ever go to undici@8's OWN fetch. The built-in fetch of the
  // packaged app (Electron's Node 24, undici 7 inside) drives a dispatcher
  // with legacy handlers that undici 8 refuses — every custom-provider call
  // failed there, while the dev host (Node 26) never showed it.
  // Review 2026-11-12 #16: undici is loaded only for such a call.
  let res: Response;
  if (dispatcher) {
    const { fetch: undiciFetch } = await import('undici');
    res = await undiciFetch(url, { ...init, dispatcher });
  } else {
    res = await fetch(url, init);
  }

  await assertFetchOk(res, {
    readBody: true,
    bodyFallback: 'API error',
    buildMessage: (status, body) => `Provider API error ${status}: ${body}`,
  });

  const data = JSON.parse(await readCappedText(res, AI_MAX_RESPONSE_BYTES)) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content ?? '';
}

/**
 * Test any OpenAI-compatible API key + endpoint with a minimal request.
 * Returns true if the request succeeds.
 */
export async function testOpenAiCompatible(
  baseUrl: string,
  apiKey: string,
  model: string,
  dispatcher?: Dispatcher,
): Promise<boolean> {
  try {
    await openAiCompatibleChat(
      baseUrl,
      apiKey,
      model,
      [{ role: 'user', content: 'Say "ok"' }],
      dispatcher,
      { timeoutMs: AI_TEST_TIMEOUT_MS },
    );
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Anthropic chat
// ---------------------------------------------------------------------------

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';

export async function anthropicProviderChat(
  apiKey: string,
  model: string,
  messages: AiChatMessage[],
  opts: AiCallOptions = {},
): Promise<string> {
  const chatMessages = messages.filter((m) => m.role !== 'system');
  const res = await fetch(ANTHROPIC_API_URL, {
    // #110: a black-holed network or a stalled answer no longer keeps the
    // chat locked for minutes; same redirect rule as every other provider.
    redirect: 'error',
    signal: AbortSignal.timeout(opts.timeoutMs ?? AI_CHAT_TIMEOUT_MS),
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      system: SYNCVAULT_SYSTEM_PROMPT,
      messages: chatMessages,
    }),
  });

  await assertFetchOk(res, {
    readBody: true,
    bodyFallback: 'Anthropic API error',
    buildMessage: (status, body) => `Anthropic API error ${status}: ${body}`,
  });

  const data = JSON.parse(await readCappedText(res, AI_MAX_RESPONSE_BYTES)) as {
    content: Array<{ type: string; text: string }>;
  };
  return data.content.find((c) => c.type === 'text')?.text ?? '';
}

export async function testAnthropicProvider(apiKey: string, model: string): Promise<boolean> {
  try {
    await anthropicProviderChat(apiKey, model, [{ role: 'user', content: 'Hi' }], {
      timeoutMs: AI_TEST_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}
