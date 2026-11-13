// ---------------------------------------------------------------------------
// SyncVault — AI Routes
// ---------------------------------------------------------------------------
// Routes:
//   GET  /api/ai/status                 Legacy GGUF feature status
//   POST /api/ai/license                Activate GGUF license key
//   POST /api/ai/model                  Set GGUF model path
//   POST /api/ai/chat                   GGUF chat completion
//   GET  /api/ai/ollama/status          Full AI provider status
//   POST /api/ai/ollama/pull/start      Start model download → { pullId }
//   GET  /api/ai/ollama/pull/:id        Poll download progress
//   DELETE /api/ai/ollama/pull/:id      Cancel download
//   POST /api/ai/ollama/chat            Ollama chat
//   POST /api/ai/provider/chat          Unified chat (all backends)
//   POST /api/ai/provider/test          Test any provider connection
//   PATCH /api/ai/settings              Save AI settings (keys in OS keyring)
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { randomUUID } from 'crypto';
import { createDecipheriv, scryptSync } from 'crypto';
import { z } from 'zod';
import { createConsoleLogger, SyncVaultError, type StructuredLogger } from '@syncvault/core';
import { validateLicenseKey } from '../services/license-service.js';
import { LlamaCppLlmService } from '../services/llm-service.js';
import {
  isOllamaRunning,
  listOllamaModels,
  pullOllamaModel,
  ollamaChat,
  isModelInstalled,
} from '../services/ollama-service.js';
import type { OllamaPullProgress } from '../services/ollama-service.js';
import {
  openAiCompatibleChat,
  testOpenAiCompatible,
  anthropicProviderChat,
  testAnthropicProvider,
  PROVIDER_BASE_URLS,
  PROVIDER_DEFAULT_MODELS,
  ANTHROPIC_MODELS,
  SYNCVAULT_SYSTEM_PROMPT,
} from '../services/ai-providers.js';
import type { AiProviderType, AiChatMessage } from '../services/ai-providers.js';
import { assertSafeExternalUrl, createPinnedDispatcher } from './url-safety.js';
import type { Dispatcher } from 'undici';
import { RATE_LIMIT_AI_MAX, RATE_LIMIT_WINDOW_MS } from '../constants.js';
import { KeyringUnavailableError, OllamaModelMissingError } from '../service-errors.js';
import { getFileLogger } from '../logger.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/** #110: the response code of a chat whose provider ran into its time limit. */
export const AI_TIMEOUT_CODE = 'ai-timeout';

/**
 * True for the rejection of an `AbortSignal.timeout` — fetch rejects with the
 * signal's `TimeoutError` itself, or a wrapper carries it as its `cause`.
 */
function isTimeoutError(err: unknown, depth = 0): boolean {
  if (depth > 3 || typeof err !== 'object' || err === null) return false;
  if ('name' in err && err.name === 'TimeoutError') return true;
  return 'cause' in err && isTimeoutError(err.cause, depth + 1);
}

const ActivateLicenseBody = z.object({ key: z.string().min(1) });
const SetModelBody = z.object({ modelPath: z.string().min(1) });
const ChatBody = z.object({
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant', 'system']), content: z.string() }))
    .min(1),
});

const OllamaPullStartBody = z.object({ model: z.string().min(1) });
const OllamaChatBody = z.object({
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant', 'system']), content: z.string() }))
    .min(1),
  model: z.string().optional(),
});

const ProviderChatBody = z.object({
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant', 'system']), content: z.string() }))
    .min(1),
});

const ProviderTestBody = z.object({
  provider: z.enum(['ollama', 'anthropic', 'openai', 'mistral', 'gemini', 'custom']),
  apiKey: z.string().optional(),
  baseUrl: z.string().optional(),
  model: z.string().optional(),
});

const LegacyAnthropicTestBody = z.object({
  key: z.string().min(1),
});

const LegacyAnthropicChatBody = z.object({
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant', 'system']), content: z.string() }))
    .min(1),
  model: z.string().optional(),
});

const AiSettingsBody = z.object({
  backend: z.enum(['ollama', 'anthropic', 'openai', 'mistral', 'gemini', 'custom']).optional(),
  ollamaModel: z.string().optional(),
  anthropicKey: z.string().optional(),
  anthropicModel: z.string().optional(),
  openaiKey: z.string().optional(),
  openaiModel: z.string().optional(),
  mistralKey: z.string().optional(),
  mistralModel: z.string().optional(),
  geminiKey: z.string().optional(),
  geminiModel: z.string().optional(),
  customUrl: z.string().optional(),
  customKey: z.string().optional(),
  customModel: z.string().optional(),
});

type ActivateLicenseBodyType = z.infer<typeof ActivateLicenseBody>;
type SetModelBodyType = z.infer<typeof SetModelBody>;
type ChatBodyType = z.infer<typeof ChatBody>;
type OllamaChatBodyType = z.infer<typeof OllamaChatBody>;
type ProviderChatBodyType = z.infer<typeof ProviderChatBody>;
type ProviderTestBodyType = z.infer<typeof ProviderTestBody>;
type AiSettingsBodyType = z.infer<typeof AiSettingsBody>;

// ---------------------------------------------------------------------------
// Settings keys
// ---------------------------------------------------------------------------

const SETTINGS_LICENSE_KEY = 'ai_license_key';
const SETTINGS_MODEL_PATH = 'ai_model_path';
/**
 * The 400 body for a provider URL `assertSafeExternalUrl` refused. The code
 * (INSECURE_PROTOCOL, PRIVATE_ADDRESS_BLOCKED, DNS_RESOLUTION_FAILED,
 * INVALID_URL) lets the app say why in the user's language (review
 * 2026-11-12 #200).
 */
function urlRefusal(err: unknown, fallback: string): { error: string; code?: string } {
  const error = err instanceof Error ? err.message : fallback;
  return err instanceof SyncVaultError ? { error, code: err.code } : { error };
}

const SETTINGS_AI_BACKEND = 'ai_backend';
const SETTINGS_OLLAMA_MODEL = 'ai_ollama_model';

// API keys (stored encrypted as base64)
const SETTINGS_ANTHROPIC_KEY = 'ai_anthropic_key';
const SETTINGS_ANTHROPIC_MODEL = 'ai_anthropic_model';
const SETTINGS_OPENAI_KEY = 'ai_openai_key';
const SETTINGS_OPENAI_MODEL = 'ai_openai_model';
const SETTINGS_MISTRAL_KEY = 'ai_mistral_key';
const SETTINGS_MISTRAL_MODEL = 'ai_mistral_model';
const SETTINGS_GEMINI_KEY = 'ai_gemini_key';
const SETTINGS_GEMINI_MODEL = 'ai_gemini_model';
const SETTINGS_CUSTOM_URL = 'ai_custom_url';
const SETTINGS_CUSTOM_KEY = 'ai_custom_key';
const SETTINGS_CUSTOM_MODEL = 'ai_custom_model';

// ---------------------------------------------------------------------------
// API key storage — OS keyring via keytar (SEC-H3 fix)
// ---------------------------------------------------------------------------
// Previously keys were AES-256-GCM encrypted with a key derived from
// COMPUTERNAME via scryptSync. That is trivially reversible by any local user
// who can read the SQLite DB. keytar delegates to the OS credential store
// (Windows DPAPI) which ties the secret to the current user's login
// credentials — the correct trust boundary for per-user secrets.

const KEYTAR_SERVICE = 'SyncVault';
const KEYTAR_ACCOUNT_PREFIX = 'ai-key-';

// keytar is a native module and is loaded on first use, never with this file:
// on a Linux system without libsecret its `dlopen` fails, and a static import
// took the whole service — every job, every Sicherung — down with it, although
// only the optional AI key storage needs the keyring.
type Keytar = typeof import('keytar');
let keytarLoad: Promise<Keytar> | undefined;
let keyringWarned = false;

async function getKeytar(): Promise<Keytar> {
  keytarLoad ??= import('keytar').then((m) => m.default);
  try {
    return await keytarLoad;
  } catch (err) {
    // Not cached: a later call tries again.
    keytarLoad = undefined;
    if (!keyringWarned) {
      keyringWarned = true;
      // The loader's message names absolute paths: log file only.
      getFileLogger().warn('OS keyring module could not be loaded — AI keys are unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw new KeyringUnavailableError();
  }
}

async function storeApiKey(provider: string, key: string): Promise<void> {
  const keytar = await getKeytar();
  if (key === '') {
    await keytar.deletePassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT_PREFIX + provider);
  } else {
    await keytar.setPassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT_PREFIX + provider, key);
  }
}

/** Throws `KeyringUnavailableError` when the keyring module cannot be loaded. */
async function readApiKey(provider: string): Promise<string | null> {
  const keytar = await getKeytar();
  return keytar.getPassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT_PREFIX + provider);
}

/** For building a provider config: without a keyring there is simply no key. */
async function loadApiKey(provider: string): Promise<string | null> {
  try {
    return await readApiKey(provider);
  } catch (err) {
    if (err instanceof KeyringUnavailableError) return null;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Legacy migration helper — kept temporarily to migrate existing installs
// ---------------------------------------------------------------------------
// The old scheme encrypted keys with AES-256-GCM, key derived from hostname.
// This private helper decrypts them so they can be moved to keytar on first run.

/**
 * @deprecated Legacy helper for the scrypt+AES-256-GCM→keytar migration
 *   introduced in v0.2.0 (SEC-H3). Scheduled for removal after **v0.3.0** —
 *   by then every supported install will have run the one-shot
 *   `migrateAiKeysToKeytar` at least once and the DB entries will all be
 *   the `'***'` sentinel, making this decrypt path unreachable.
 *
 *   When removing: also delete `migrateAiKeysToKeytar`, its call site in
 *   `server.ts::createServer`, and the unit tests in `ai-routes.spec.ts`
 *   under the `describe('migrateAiKeysToKeytar')` block.
 */
function _legacyDecryptApiKey(encrypted: string): string {
  if (!encrypted) return '';
  try {
    const _ENC_SALT = Buffer.from('syncvault-ai-v1', 'utf8');
    const _ENC_PASSWORD =
      'sv-ai-' + (process.env['COMPUTERNAME'] ?? process.env['HOSTNAME'] ?? 'local');
    const _ENC_KEY = scryptSync(_ENC_PASSWORD, _ENC_SALT, 32);
    const buf = Buffer.from(encrypted, 'base64');
    if (buf.length < 29) return ''; // too short to be valid
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', _ENC_KEY, iv);
    decipher.setAuthTag(tag);
    return decipher.update(ct).toString('utf8') + decipher.final('utf8');
  } catch {
    return ''; // corrupted or from a different machine
  }
}

// ---------------------------------------------------------------------------
// One-shot migration: scrypt DB entries → OS keyring
// ---------------------------------------------------------------------------
// Safe to call on every startup — no-op after the first pass.
// Exported so server.ts can call it right after repos are created.

// Minimal subset of Repositories needed for migration (avoids circular import)
interface AiMigrationRepos {
  settings: {
    get(key: string): string | null;
    set(key: string, value: string): void;
  };
}

/**
 * @deprecated Companion to `_legacyDecryptApiKey`. Scheduled for removal
 *   after **v0.3.0** — see the JSDoc on that function for the removal
 *   checklist. After removal, server.ts should drop the migration call
 *   at line ~173 entirely.
 */
export async function migrateAiKeysToKeytar(
  repos: AiMigrationRepos,
  logger: StructuredLogger = createConsoleLogger('ai-key-migration'),
): Promise<boolean> {
  // False when a key could not be moved: the caller then leaves the one-shot
  // flag unset and the next start tries again.
  let complete = true;
  const providers: Array<{ provider: string; settingsKey: string }> = [
    { provider: 'anthropic', settingsKey: SETTINGS_ANTHROPIC_KEY },
    { provider: 'openai', settingsKey: SETTINGS_OPENAI_KEY },
    { provider: 'mistral', settingsKey: SETTINGS_MISTRAL_KEY },
    { provider: 'gemini', settingsKey: SETTINGS_GEMINI_KEY },
    { provider: 'custom', settingsKey: SETTINGS_CUSTOM_KEY },
  ];
  for (const { provider, settingsKey } of providers) {
    const stored = repos.settings.get(settingsKey);
    // Skip entries that are already migrated ('***'), empty, or absent
    if (!stored || stored === '***' || stored === '') continue;
    try {
      const decrypted = _legacyDecryptApiKey(stored);
      if (!decrypted) {
        // SEC-H4 (audit v0.4.2): before this fix the ciphertext stayed in
        // SQLite when decrypt failed. The scrypt password is
        // `'sv-ai-' + process.env.COMPUTERNAME` — trivially reversible on
        // the same host — so a later DB exfil (support bundle, misplaced
        // backup, etc.) could still recover the key if migration never
        // completed. Blank the stored value so the DB row is worthless and
        // the user gets an honest "re-enter your key" prompt in Settings.
        repos.settings.set(settingsKey, '');
        logger.warn('Legacy AI key could not be decrypted — cleared from DB, user must re-enter', {
          provider,
          settingsKey,
        });
        continue;
      }
      const keytar = await getKeytar();
      await keytar.setPassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT_PREFIX + provider, decrypted);
      repos.settings.set(settingsKey, '***'); // mark as migrated
      logger.info('Moved AI key to OS keyring', { provider });
    } catch (err) {
      // The stored row stays as it is — neither marked '***' (the keyring
      // never got the key) nor blanked (the key would be lost).
      complete = false;
      logger.warn('Failed to migrate AI key', {
        provider,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return complete;
}

// ---------------------------------------------------------------------------
// Active pull tracking (in-memory, per-process)
// ---------------------------------------------------------------------------

interface ActivePull {
  model: string;
  status: string;
  percent: number;
  done: boolean;
  error?: string;
  abort: AbortController;
}

const activePulls = new Map<string, ActivePull>();

// ---------------------------------------------------------------------------
// Module-level LLM service instance (singleton per server process)
// ---------------------------------------------------------------------------

export let llmService = new LlamaCppLlmService();

export function setLlmService(svc: LlamaCppLlmService): void {
  llmService = svc;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function buildProviderConfig(
  settings: Record<string, string>,
): Promise<Record<string, string>> {
  const [anthropicKey, openaiKey, mistralKey, geminiKey, customKey] = await Promise.all([
    loadApiKey('anthropic'),
    loadApiKey('openai'),
    loadApiKey('mistral'),
    loadApiKey('gemini'),
    loadApiKey('custom'),
  ]);
  return {
    anthropicKey: anthropicKey ?? '',
    anthropicModel: settings[SETTINGS_ANTHROPIC_MODEL] ?? ANTHROPIC_MODELS[0] ?? '',
    openaiKey: openaiKey ?? '',
    openaiModel: settings[SETTINGS_OPENAI_MODEL] ?? PROVIDER_DEFAULT_MODELS.openai ?? '',
    mistralKey: mistralKey ?? '',
    mistralModel: settings[SETTINGS_MISTRAL_MODEL] ?? PROVIDER_DEFAULT_MODELS.mistral ?? '',
    geminiKey: geminiKey ?? '',
    geminiModel: settings[SETTINGS_GEMINI_MODEL] ?? PROVIDER_DEFAULT_MODELS.gemini ?? '',
    customUrl: settings[SETTINGS_CUSTOM_URL] ?? '',
    customKey: customKey ?? '',
    customModel: settings[SETTINGS_CUSTOM_MODEL] ?? '',
  };
}

async function runProviderChat(
  provider: AiProviderType,
  cfg: Awaited<ReturnType<typeof buildProviderConfig>>,
  messages: AiChatMessage[],
  customDispatcher?: Dispatcher,
): Promise<string> {
  switch (provider) {
    case 'anthropic':
      return anthropicProviderChat(
        cfg['anthropicKey'] ?? '',
        cfg['anthropicModel'] ?? '',
        messages,
      );
    case 'openai':
      return openAiCompatibleChat(
        PROVIDER_BASE_URLS.openai ?? '',
        cfg['openaiKey'] ?? '',
        cfg['openaiModel'] ?? '',
        messages,
      );
    case 'mistral':
      return openAiCompatibleChat(
        PROVIDER_BASE_URLS.mistral ?? '',
        cfg['mistralKey'] ?? '',
        cfg['mistralModel'] ?? '',
        messages,
      );
    case 'gemini':
      return openAiCompatibleChat(
        PROVIDER_BASE_URLS.gemini ?? '',
        cfg['geminiKey'] ?? '',
        cfg['geminiModel'] ?? '',
        messages,
      );
    case 'custom':
      return openAiCompatibleChat(
        cfg['customUrl'] ?? '',
        cfg['customKey'] ?? '',
        cfg['customModel'] ?? '',
        messages,
        customDispatcher,
      );
    case 'ollama':
    default: {
      const model = cfg['ollamaModel'] ?? 'phi3:mini';
      const messagesWithSystem = [
        { role: 'system' as const, content: SYNCVAULT_SYSTEM_PROMPT },
        ...messages.filter((m) => m.role !== 'system'),
      ];
      return ollamaChat(model, messagesWithSystem);
    }
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function aiRoutes(app: FastifyInstance): void {
  const repos = app.repos;

  // SVC-9 (review 2026-10-03): every route that runs inference, loads a model
  // or opens an outbound connection carries the strict AI limit — not just
  // the two "provider" routes. The legacy and Ollama routes did the same work
  // under only the global 100/min.
  const aiLimit = {
    config: { rateLimit: { max: RATE_LIMIT_AI_MAX, timeWindow: RATE_LIMIT_WINDOW_MS } },
  };

  /**
   * Log the real failure server-side and answer with a fixed message. The
   * error text of a model load, an inference run or a provider call carries
   * absolute model paths, upstream response bodies, sometimes request URLs —
   * none of which belongs in a response body (CLEAN-05 envelope convention).
   */
  /** Any custom-provider key present — in the keyring or as a settings value. */
  const customKeyIsStored = async (): Promise<boolean> => {
    const marker = repos.settings.get(SETTINGS_CUSTOM_KEY);
    if (marker !== null && marker !== '') return true;
    try {
      const key = await readApiKey('custom');
      return key !== null && key !== '';
    } catch {
      // A keyring we cannot read cannot prove there is no key — refuse.
      return true;
    }
  };

  const fail500 = (reply: FastifyReply, err: unknown, what: string): FastifyReply => {
    // #110: a provider that did not answer within its time limit is a 504 with
    // a stable code, so the chat can say "took too long" instead of "failed".
    if (isTimeoutError(err)) {
      app.log.warn({ err }, `${what}: timed out`);
      return reply.status(504).send({ error: 'AI request timed out', code: AI_TIMEOUT_CODE });
    }
    // #177: Ollama runs but the chosen model is not installed.
    if (err instanceof OllamaModelMissingError) {
      app.log.warn({ err }, `${what}: model not installed`);
      return reply.status(409).send({ error: 'AI model not installed', code: err.code });
    }
    app.log.error({ err }, what);
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return reply.status(500).send({ error: what, ...(typeof code === 'string' ? { code } : {}) });
  };

  // ── GET /api/ai/status ────────────────────────────────────────────────
  // Legacy GGUF feature status (kept for backward compatibility).

  app.get('/ai/status', async (_req: FastifyRequest, reply: FastifyReply) => {
    const settings = repos.settings.getAll();
    const storedKey = settings[SETTINGS_LICENSE_KEY];
    const licensed = storedKey !== undefined && validateLicenseKey(storedKey);
    return reply.send({
      data: {
        licensed,
        modelLoaded: llmService.isReady(),
        modelPath: llmService.getModelPath() ?? settings[SETTINGS_MODEL_PATH] ?? null,
      },
    });
  });

  // ── POST /api/ai/license ──────────────────────────────────────────────

  app.post(
    '/ai/license',
    async (request: FastifyRequest<{ Body: ActivateLicenseBodyType }>, reply: FastifyReply) => {
      const parsed = ActivateLicenseBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
      }
      if (!validateLicenseKey(parsed.data.key)) {
        return reply.status(422).send({ error: 'Invalid license key' });
      }
      repos.settings.set(SETTINGS_LICENSE_KEY, parsed.data.key);
      return reply.send({ data: { activated: true } });
    },
  );

  // ── POST /api/ai/model ────────────────────────────────────────────────

  app.post(
    '/ai/model',
    aiLimit,
    async (request: FastifyRequest<{ Body: SetModelBodyType }>, reply: FastifyReply) => {
      const parsed = SetModelBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
      }
      const settings = repos.settings.getAll();
      const storedKey = settings[SETTINGS_LICENSE_KEY];
      if (!storedKey || !validateLicenseKey(storedKey)) {
        return reply.status(403).send({ error: 'AI Bot license not activated' });
      }
      const { modelPath } = parsed.data;
      repos.settings.set(SETTINGS_MODEL_PATH, modelPath);
      try {
        await llmService.loadModel(modelPath);
      } catch (err) {
        return fail500(reply, err, 'Model load failed');
      }
      return reply.send({ data: { modelLoaded: true, modelPath } });
    },
  );

  // ── POST /api/ai/chat ─────────────────────────────────────────────────
  // Legacy GGUF chat endpoint.

  app.post(
    '/ai/chat',
    aiLimit,
    async (request: FastifyRequest<{ Body: ChatBodyType }>, reply: FastifyReply) => {
      const parsed = ChatBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
      }
      const settings = repos.settings.getAll();
      const storedKey = settings[SETTINGS_LICENSE_KEY];
      if (!storedKey || !validateLicenseKey(storedKey)) {
        return reply.status(403).send({ error: 'AI Bot license not activated' });
      }
      if (!llmService.isReady()) {
        const savedModelPath = settings[SETTINGS_MODEL_PATH];
        if (savedModelPath) {
          try {
            await llmService.loadModel(savedModelPath);
          } catch {
            return reply.status(503).send({ error: 'AI model failed to load.' });
          }
        } else {
          return reply.status(503).send({ error: 'No AI model configured.' });
        }
      }
      try {
        const reply_text = await llmService.chat(parsed.data.messages);
        return reply.send({ data: { reply: reply_text } });
      } catch (err) {
        return fail500(reply, err, 'Inference failed');
      }
    },
  );

  // ── GET /api/ai/ollama/status ─────────────────────────────────────────

  app.get('/ai/ollama/status', async (_req: FastifyRequest, reply: FastifyReply) => {
    try {
      const running = await isOllamaRunning();
      const models = running ? await listOllamaModels() : [];
      const settings = repos.settings.getAll();
      const backend = (settings[SETTINGS_AI_BACKEND] ?? 'ollama') as AiProviderType;
      const cfg = await buildProviderConfig(settings);

      const keySet: Partial<Record<AiProviderType, boolean>> = {
        anthropic: Boolean(cfg.anthropicKey),
        openai: Boolean(cfg.openaiKey),
        mistral: Boolean(cfg.mistralKey),
        gemini: Boolean(cfg.geminiKey),
        custom: Boolean(cfg.customUrl),
      };

      // #177: Ollama is only ready when the model the chat will ask for is
      // installed — otherwise every message failed with a generic error and
      // the panel never offered the download.
      const ollamaModel = settings[SETTINGS_OLLAMA_MODEL] ?? 'phi3:mini';
      const modelInstalled = running && isModelInstalled(ollamaModel, models);
      const configured =
        (backend === 'ollama' && modelInstalled) ||
        (backend !== 'ollama' && Boolean(keySet[backend]));

      return reply.send({
        data: {
          running,
          models,
          backend,
          ollamaModel,
          modelInstalled,
          // Anthropic
          anthropicKeySet: keySet.anthropic,
          anthropicModel: cfg.anthropicModel,
          availableAnthropicModels: ANTHROPIC_MODELS,
          // OpenAI
          openaiKeySet: keySet.openai,
          openaiModel: cfg.openaiModel,
          // Mistral
          mistralKeySet: keySet.mistral,
          mistralModel: cfg.mistralModel,
          // Gemini
          geminiKeySet: keySet.gemini,
          geminiModel: cfg.geminiModel,
          // Custom
          customUrl: cfg.customUrl,
          customKeySet: keySet.custom,
          customModel: cfg.customModel,
          configured,
        },
      });
    } catch (err) {
      return fail500(reply, err, 'Status check failed');
    }
  });

  // ── POST /api/ai/ollama/pull/start ────────────────────────────────────
  // Starts an async model download. Returns { pullId } immediately.
  // Client polls GET /api/ai/ollama/pull/:id for progress.

  app.post(
    '/ai/ollama/pull/start',
    aiLimit,
    async (request: FastifyRequest<{ Body: z.infer<typeof OllamaPullStartBody> }>, reply) => {
      const parsed = OllamaPullStartBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request' });
      }
      const { model } = parsed.data;

      // Limit concurrent pulls
      const activeCount = Array.from(activePulls.values()).filter((p) => !p.done).length;
      if (activeCount >= 3) {
        return reply.status(429).send({ error: 'Too many concurrent pulls. Maximum 3.' });
      }

      // Check if the same model is already being pulled
      for (const [, pull] of activePulls) {
        if (pull.model === model && !pull.done) {
          return reply.status(409).send({ error: `Model "${model}" is already being pulled.` });
        }
      }

      const pullId = randomUUID();
      const abort = new AbortController();

      const pullState: ActivePull = {
        model,
        status: 'starting',
        percent: 0,
        done: false,
        abort,
      };
      activePulls.set(pullId, pullState);

      // Run pull in background
      pullOllamaModel(
        model,
        (evt: OllamaPullProgress) => {
          pullState.status = evt.status;
          if (evt.percent !== undefined) pullState.percent = evt.percent;
        },
        abort.signal,
      )
        .then(() => {
          pullState.done = true;
          pullState.status = 'success';
          pullState.percent = 100;
          repos.settings.set(SETTINGS_OLLAMA_MODEL, model);
          // Clean up after 5 min
          setTimeout(() => activePulls.delete(pullId), 5 * 60 * 1000);
        })
        .catch((err: unknown) => {
          pullState.done = true;
          // Polled by the client; keep the detail in the log, not the body.
          app.log.warn({ err, model }, 'Ollama model pull failed');
          pullState.error = 'Pull failed';
          setTimeout(() => activePulls.delete(pullId), 60_000);
        });

      return reply.send({ data: { pullId } });
    },
  );

  // ── GET /api/ai/ollama/pull/:id ───────────────────────────────────────
  // Poll pull progress. Returns { status, percent, done, error? }.

  app.get(
    '/ai/ollama/pull/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const state = activePulls.get(request.params.id);
      if (!state) return reply.status(404).send({ error: 'Pull not found' });
      return reply.send({
        data: {
          model: state.model,
          status: state.status,
          percent: state.percent,
          done: state.done,
          error: state.error,
        },
      });
    },
  );

  // ── DELETE /api/ai/ollama/pull/:id ────────────────────────────────────
  // Cancel an in-progress pull.

  app.delete(
    '/ai/ollama/pull/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const state = activePulls.get(request.params.id);
      if (!state) return reply.status(404).send({ error: 'Pull not found' });
      state.abort.abort();
      activePulls.delete(request.params.id);
      return reply.send({ data: { cancelled: true } });
    },
  );

  // ── POST /api/ai/ollama/chat ──────────────────────────────────────────

  app.post(
    '/ai/ollama/chat',
    aiLimit,
    async (request: FastifyRequest<{ Body: OllamaChatBodyType }>, reply: FastifyReply) => {
      const parsed = OllamaChatBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
      }
      const settings = repos.settings.getAll();
      const model = parsed.data.model ?? settings[SETTINGS_OLLAMA_MODEL] ?? 'phi3:mini';
      const messagesWithSystem = [
        { role: 'system' as const, content: SYNCVAULT_SYSTEM_PROMPT },
        ...parsed.data.messages,
      ];
      try {
        const text = await ollamaChat(model, messagesWithSystem);
        return reply.send({ data: { reply: text } });
      } catch (err) {
        return fail500(reply, err, 'Ollama chat failed');
      }
    },
  );

  // ── POST /api/ai/provider/chat ────────────────────────────────────────
  // Unified chat endpoint — routes to the configured backend automatically.

  app.post<{ Body: ProviderChatBodyType }>(
    '/ai/provider/chat',
    aiLimit,
    async (request: FastifyRequest<{ Body: ProviderChatBodyType }>, reply: FastifyReply) => {
      const parsed = ProviderChatBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request' });
      }
      const settings = repos.settings.getAll();
      const backend = (settings[SETTINGS_AI_BACKEND] ?? 'ollama') as AiProviderType;
      const cfg = await buildProviderConfig(settings);

      // SEC-C3 / SSRF-REBIND: When using the custom backend, validate the
      // stored URL before forwarding it to fetch() AND pin the outbound
      // connection to the validated addresses so it cannot be DNS-rebound to a
      // private address between the check and the connect.
      let customDispatcher: Dispatcher | undefined;
      if (backend === 'custom' && cfg.customUrl) {
        try {
          const safe = await assertSafeExternalUrl(cfg.customUrl);
          customDispatcher = await createPinnedDispatcher(safe);
        } catch (err) {
          return reply.status(400).send(urlRefusal(err, 'Invalid custom URL'));
        }
      }

      // For Ollama, pass the model separately
      const ollamaCfg: Record<string, string> = {
        ...cfg,
        ollamaModel: settings[SETTINGS_OLLAMA_MODEL] ?? 'phi3:mini',
      };

      try {
        const text = await runProviderChat(
          backend,
          ollamaCfg,
          parsed.data.messages,
          customDispatcher,
        );
        return reply.send({ data: { reply: text } });
      } catch (err) {
        return fail500(reply, err, 'Chat failed');
      } finally {
        // Free the pinned connection pool (one-shot request).
        if (customDispatcher) {
          await customDispatcher.close().catch(() => undefined);
        }
      }
    },
  );

  // ── POST /api/ai/provider/test ────────────────────────────────────────
  // Test any provider connection.

  app.post<{ Body: ProviderTestBodyType }>(
    '/ai/provider/test',
    aiLimit,
    async (request: FastifyRequest<{ Body: ProviderTestBodyType }>, reply: FastifyReply) => {
      const parsed = ProviderTestBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request' });
      }
      const { provider, baseUrl = '', model = '' } = parsed.data;
      let apiKey = parsed.data.apiKey?.trim() ?? '';
      // #176: no typed key means "test the stored one". A named provider's URL
      // is fixed, so its stored key may always be used. The custom key only
      // ever goes to the URL it was stored with (SEC-11): a different URL
      // needs the key typed again.
      if (apiKey === '' && provider !== 'ollama') {
        const storedUrl = repos.settings.get(SETTINGS_CUSTOM_URL) ?? '';
        const keyMayTravel =
          provider !== 'custom' || (storedUrl !== '' && storedUrl === baseUrl.trim());
        if (keyMayTravel) apiKey = (await loadApiKey(provider)) ?? '';
      }

      // SEC-C3 / SSRF-REBIND: Validate user-supplied baseUrl before any
      // outbound fetch AND pin the connection to the validated addresses.
      // For 'custom' the baseUrl comes directly from the request body.
      // For known providers we use hardcoded PROVIDER_BASE_URLS, but if the
      // caller passed a baseUrl as a fallback we must still validate it.
      let customDispatcher: Dispatcher | undefined;
      if (provider === 'custom' && baseUrl) {
        try {
          const safe = await assertSafeExternalUrl(baseUrl);
          customDispatcher = await createPinnedDispatcher(safe);
        } catch (err) {
          return reply.status(400).send(urlRefusal(err, 'Invalid URL'));
        }
      }

      let valid = false;
      try {
        if (provider === 'ollama') {
          valid = await isOllamaRunning();
        } else if (provider === 'anthropic') {
          valid = await testAnthropicProvider(apiKey, model || ANTHROPIC_MODELS[0]);
        } else if (provider === 'custom') {
          valid = await testOpenAiCompatible(baseUrl, apiKey, model, customDispatcher);
        } else {
          // openai / mistral / gemini
          const url = PROVIDER_BASE_URLS[provider] ?? baseUrl;
          // #81: test the model the user entered — the one chat will use —
          // and fall back to the default only when none was given.
          const testModel = model.trim() || PROVIDER_DEFAULT_MODELS[provider] || '';
          valid = await testOpenAiCompatible(url, apiKey, testModel);
        }
      } catch {
        valid = false;
      } finally {
        if (customDispatcher) {
          await customDispatcher.close().catch(() => undefined);
        }
      }
      return reply.send({ data: { valid } });
    },
  );

  // ── PATCH /api/ai/settings ────────────────────────────────────────────
  // Persists AI settings; API keys are stored in the OS keyring via keytar.
  // The settings DB entry is set to '***' (key present) or '' (key cleared)
  // so the UI can show "key is set" without ever reading the actual secret.

  app.patch(
    '/ai/settings',
    async (request: FastifyRequest<{ Body: AiSettingsBodyType }>, reply: FastifyReply) => {
      const parsed = AiSettingsBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
      }
      const body = parsed.data;

      // SEC-11 (review 2026-10-03): moving the custom endpoint while a key is
      // stored sends that key to the new host on the next chat. Re-entering
      // the key (or clearing the URL) is the proof the user meant it. Checked
      // before anything is written, so a refused request changes nothing.
      //
      // "A key is stored" is decided on the real storage, not on the settings
      // marker alone: the key lives in the OS keyring and the marker is only
      // a hint for the UI — a missing or differently spelled marker must not
      // switch the guard off (fail closed).
      const urlChanges =
        body.customUrl !== undefined &&
        body.customUrl !== '' &&
        body.customKey === undefined &&
        (repos.settings.get(SETTINGS_CUSTOM_URL) ?? '') !== body.customUrl;
      if (urlChanges && (await customKeyIsStored())) {
        return reply.status(400).send({
          error: 'Enter the API key again to change the custom provider URL',
          code: 'SECRET_REQUIRED',
        });
      }

      // A key can only be stored in the OS keyring (SEC-H3: never in the
      // settings DB instead). Checked before anything is written, so a
      // refused request changes nothing.
      const writesKey = [
        body.anthropicKey,
        body.openaiKey,
        body.mistralKey,
        body.geminiKey,
        body.customKey,
      ].some((key) => key !== undefined);
      if (writesKey) {
        try {
          await getKeytar();
        } catch (err) {
          if (!(err instanceof KeyringUnavailableError)) throw err;
          return reply.status(503).send({ error: err.message, code: err.code });
        }
      }

      // SSRF: validate at write time, not just at chat/test time. Persisting
      // an unchecked URL lets an attacker store a private-IP / metadata
      // endpoint (e.g. 169.254.169.254) that a later code path could dial.
      // Empty string is the "clear it" signal and is allowed through.
      // Checked before anything is written (review 2026-11-12 #200: the
      // backend used to be stored as 'custom' before a refused URL).
      if (body.customUrl !== undefined && body.customUrl !== '') {
        try {
          await assertSafeExternalUrl(body.customUrl);
        } catch (err) {
          return reply.status(400).send(urlRefusal(err, 'Invalid custom URL'));
        }
      }

      if (body.backend) repos.settings.set(SETTINGS_AI_BACKEND, body.backend);
      if (body.ollamaModel) repos.settings.set(SETTINGS_OLLAMA_MODEL, body.ollamaModel);

      if (body.anthropicKey !== undefined) {
        await storeApiKey('anthropic', body.anthropicKey);
        repos.settings.set(SETTINGS_ANTHROPIC_KEY, body.anthropicKey ? '***' : '');
      }
      if (body.anthropicModel) repos.settings.set(SETTINGS_ANTHROPIC_MODEL, body.anthropicModel);

      if (body.openaiKey !== undefined) {
        await storeApiKey('openai', body.openaiKey);
        repos.settings.set(SETTINGS_OPENAI_KEY, body.openaiKey ? '***' : '');
      }
      if (body.openaiModel) repos.settings.set(SETTINGS_OPENAI_MODEL, body.openaiModel);

      if (body.mistralKey !== undefined) {
        await storeApiKey('mistral', body.mistralKey);
        repos.settings.set(SETTINGS_MISTRAL_KEY, body.mistralKey ? '***' : '');
      }
      if (body.mistralModel) repos.settings.set(SETTINGS_MISTRAL_MODEL, body.mistralModel);

      if (body.geminiKey !== undefined) {
        await storeApiKey('gemini', body.geminiKey);
        repos.settings.set(SETTINGS_GEMINI_KEY, body.geminiKey ? '***' : '');
      }
      if (body.geminiModel) repos.settings.set(SETTINGS_GEMINI_MODEL, body.geminiModel);

      if (body.customUrl !== undefined) {
        repos.settings.set(SETTINGS_CUSTOM_URL, body.customUrl);
      }
      if (body.customKey !== undefined) {
        await storeApiKey('custom', body.customKey);
        repos.settings.set(SETTINGS_CUSTOM_KEY, body.customKey ? '***' : '');
      }
      if (body.customModel) repos.settings.set(SETTINGS_CUSTOM_MODEL, body.customModel);

      return reply.send({ data: { ok: true } });
    },
  );

  // ── POST /api/ai/anthropic/test (legacy) ─────────────────────────────

  app.post('/ai/anthropic/test', aiLimit, async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = LegacyAnthropicTestBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
    }
    const valid = await testAnthropicProvider(parsed.data.key, ANTHROPIC_MODELS[0]);
    return reply.send({ data: { valid } });
  });

  // ── POST /api/ai/anthropic/chat (legacy) ─────────────────────────────

  app.post('/ai/anthropic/chat', aiLimit, async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = LegacyAnthropicChatBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
    }
    const settings = repos.settings.getAll();
    const cfg = await buildProviderConfig(settings);
    const model = parsed.data.model ?? cfg.anthropicModel ?? ANTHROPIC_MODELS[0];
    try {
      const text = await anthropicProviderChat(
        cfg['anthropicKey'] ?? '',
        model,
        parsed.data.messages,
      );
      return reply.send({ data: { reply: text } });
    } catch (err) {
      return fail500(reply, err, 'Anthropic chat failed');
    }
  });
}
