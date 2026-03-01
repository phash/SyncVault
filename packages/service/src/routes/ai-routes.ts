// ---------------------------------------------------------------------------
// SyncVault — AI Job Creator Routes (Premium — Local Bot)
// ---------------------------------------------------------------------------
// Requires a valid one-time license key, validated offline via HMAC-SHA256.
// Inference is performed by a locally installed GGUF model via node-llama-cpp.
//
// Routes:
//   GET  /api/ai/status          Feature status (licensed, model loaded, etc.)
//   POST /api/ai/license         Activate license key
//   POST /api/ai/model           Set & load GGUF model path
//   POST /api/ai/chat            Chat completion (job creator assistant)
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { validateLicenseKey } from '../services/license-service.js';
import { LlamaCppLlmService } from '../services/llm-service.js';
import type { ChatMessage } from '../services/llm-service.js';
import {
  isOllamaRunning,
  listOllamaModels,
  pullOllamaModel,
  ollamaChat,
} from '../services/ollama-service.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const ActivateLicenseBody = z.object({
  key: z.string().min(1),
});

const SetModelBody = z.object({
  modelPath: z.string().min(1),
});

const ChatBody = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant', 'system']),
        content: z.string(),
      }),
    )
    .min(1),
});

const OllamaPullBody = z.object({ model: z.string().min(1) });
const OllamaChatBody = z.object({
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant', 'system']), content: z.string() }))
    .min(1),
  model: z.string().optional(),
});

const AnthropicTestBody = z.object({ key: z.string().min(1) });
const AnthropicChatBody = z.object({
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant', 'system']), content: z.string() }))
    .min(1),
  model: z.string().optional(),
});

type OllamaPullBodyType = z.infer<typeof OllamaPullBody>;
type OllamaChatBodyType = z.infer<typeof OllamaChatBody>;
type AnthropicTestBodyType = z.infer<typeof AnthropicTestBody>;
type AnthropicChatBodyType = z.infer<typeof AnthropicChatBody>;

type ActivateLicenseBodyType = z.infer<typeof ActivateLicenseBody>;
type SetModelBodyType = z.infer<typeof SetModelBody>;
type ChatBodyType = z.infer<typeof ChatBody>;

// ---------------------------------------------------------------------------
// Module-level LLM service instance (singleton per server process)
// ---------------------------------------------------------------------------

/** Exported for testing — allows resetting between test runs. */
export let llmService = new LlamaCppLlmService();

/** Replace the LLM service (for testing). */
export function setLlmService(svc: LlamaCppLlmService): void {
  llmService = svc;
}

// ---------------------------------------------------------------------------
// Settings keys
// ---------------------------------------------------------------------------

const SETTINGS_LICENSE_KEY = 'ai_license_key';
const SETTINGS_MODEL_PATH = 'ai_model_path';
const SETTINGS_AI_BACKEND = 'ai_backend';
const SETTINGS_OLLAMA_MODEL = 'ai_ollama_model';
const SETTINGS_ANTHROPIC_KEY = 'ai_anthropic_key';
const SETTINGS_ANTHROPIC_MODEL = 'ai_anthropic_model';
const OLLAMA_SYSTEM_PROMPT =
  'You are a helpful assistant embedded in SyncVault, a Windows desktop file backup and synchronization application. ' +
  'Help users configure backup jobs, sync pipelines, triggers, filters, and storage adapters (Local, FTP, SFTP, S3, OneDrive). ' +
  'Keep answers concise and focused on SyncVault features.';

// ---------------------------------------------------------------------------
// Anthropic API helpers (native fetch, no SDK needed)
// ---------------------------------------------------------------------------

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_MODELS = ['claude-haiku-4-5-20251001', 'claude-sonnet-4-6', 'claude-opus-4-6'];

async function anthropicChat(
  apiKey: string,
  model: string,
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
): Promise<string> {
  // Extract system prompt if present
  const systemMessages = messages.filter((m) => m.role === 'system');
  const chatMessages = messages.filter((m) => m.role !== 'system');
  const system =
    systemMessages.length > 0
      ? systemMessages.map((m) => m.content).join('\n')
      : OLLAMA_SYSTEM_PROMPT;

  const response = await fetch(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model, max_tokens: 1024, system, messages: chatMessages }),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => 'Anthropic API error');
    throw new Error(`Anthropic API error ${response.status}: ${text}`);
  }

  const data = (await response.json()) as {
    content: Array<{ type: string; text: string }>;
  };
  const textBlock = data.content.find((c) => c.type === 'text');
  return textBlock?.text ?? '';
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function aiRoutes(app: FastifyInstance): void {
  const repos = app.repos;

  // ── GET /api/ai/status ────────────────────────────────────────────────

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

      const { key } = parsed.data;
      if (!validateLicenseKey(key)) {
        return reply.status(422).send({ error: 'Invalid license key' });
      }

      repos.settings.set(SETTINGS_LICENSE_KEY, key);
      return reply.send({ data: { activated: true } });
    },
  );

  // ── POST /api/ai/model ────────────────────────────────────────────────

  app.post(
    '/ai/model',
    async (request: FastifyRequest<{ Body: SetModelBodyType }>, reply: FastifyReply) => {
      const parsed = SetModelBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
      }

      // Check license first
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
        const message = err instanceof Error ? err.message : 'Failed to load model';
        return reply.status(500).send({ error: `Model load failed: ${message}` });
      }

      return reply.send({ data: { modelLoaded: true, modelPath } });
    },
  );

  // ── POST /api/ai/chat ─────────────────────────────────────────────────

  app.post(
    '/ai/chat',
    async (request: FastifyRequest<{ Body: ChatBodyType }>, reply: FastifyReply) => {
      const parsed = ChatBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
      }

      // Validate license
      const settings = repos.settings.getAll();
      const storedKey = settings[SETTINGS_LICENSE_KEY];
      if (!storedKey || !validateLicenseKey(storedKey)) {
        return reply.status(403).send({ error: 'AI Bot license not activated' });
      }

      // Check model readiness
      if (!llmService.isReady()) {
        const savedModelPath = settings[SETTINGS_MODEL_PATH];
        if (savedModelPath) {
          // Attempt lazy load
          try {
            await llmService.loadModel(savedModelPath);
          } catch {
            return reply
              .status(503)
              .send({ error: 'AI model failed to load. Check the model path in Settings.' });
          }
        } else {
          return reply
            .status(503)
            .send({ error: 'No AI model configured. Set a model path first.' });
        }
      }

      try {
        const messages = parsed.data.messages as ChatMessage[];
        const reply_text = await llmService.chat(messages);
        return reply.send({ data: { reply: reply_text } });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Inference failed';
        return reply.status(500).send({ error: message });
      }
    },
  );

  // ── GET /api/ai/ollama/status ─────────────────────────────────────────

  app.get('/ai/ollama/status', async (_req: FastifyRequest, reply: FastifyReply) => {
    try {
      const running = await isOllamaRunning();
      const models = running ? await listOllamaModels() : [];
      const settings = repos.settings.getAll();
      const backend = (settings[SETTINGS_AI_BACKEND] ?? 'ollama') as 'ollama' | 'anthropic';
      const anthropicKeySet = Boolean(settings[SETTINGS_ANTHROPIC_KEY]);
      const configured =
        (backend === 'ollama' && (running || models.length > 0)) ||
        (backend === 'anthropic' && anthropicKeySet);
      return reply.send({
        data: {
          running,
          models,
          backend,
          ollamaModel: settings[SETTINGS_OLLAMA_MODEL] ?? 'phi3:mini',
          anthropicKeySet,
          anthropicModel: settings[SETTINGS_ANTHROPIC_MODEL] ?? ANTHROPIC_MODELS[0],
          configured,
          availableAnthropicModels: ANTHROPIC_MODELS,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Status check failed';
      return reply.status(500).send({ error: message });
    }
  });

  // ── POST /api/ai/ollama/pull ──────────────────────────────────────────

  app.post(
    '/ai/ollama/pull',
    async (request: FastifyRequest<{ Body: OllamaPullBodyType }>, reply: FastifyReply) => {
      const parsed = OllamaPullBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
      }
      try {
        await pullOllamaModel(parsed.data.model);
        repos.settings.set(SETTINGS_OLLAMA_MODEL, parsed.data.model);
        return reply.send({ data: { done: true } });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Pull failed';
        return reply.status(500).send({ error: message });
      }
    },
  );

  // ── POST /api/ai/ollama/chat ──────────────────────────────────────────

  app.post(
    '/ai/ollama/chat',
    async (request: FastifyRequest<{ Body: OllamaChatBodyType }>, reply: FastifyReply) => {
      const parsed = OllamaChatBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
      }
      const settings = repos.settings.getAll();
      const model = parsed.data.model ?? settings[SETTINGS_OLLAMA_MODEL] ?? 'phi3:mini';
      const messagesWithSystem = [
        { role: 'system' as const, content: OLLAMA_SYSTEM_PROMPT },
        ...parsed.data.messages,
      ];
      try {
        const text = await ollamaChat(model, messagesWithSystem);
        return reply.send({ data: { reply: text } });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Ollama chat failed';
        return reply.status(500).send({ error: message });
      }
    },
  );

  // ── PATCH /api/ai/settings ────────────────────────────────────────────
  // Saves ai_backend and ai_ollama_model settings.

  app.patch(
    '/ai/settings',
    async (
      request: FastifyRequest<{
        Body: {
          backend?: string;
          ollamaModel?: string;
          anthropicKey?: string;
          anthropicModel?: string;
        };
      }>,
      reply: FastifyReply,
    ) => {
      const body = request.body as {
        backend?: string;
        ollamaModel?: string;
        anthropicKey?: string;
        anthropicModel?: string;
      };
      if (body.backend === 'ollama' || body.backend === 'anthropic') {
        repos.settings.set(SETTINGS_AI_BACKEND, body.backend);
      }
      if (typeof body.ollamaModel === 'string' && body.ollamaModel) {
        repos.settings.set(SETTINGS_OLLAMA_MODEL, body.ollamaModel);
      }
      if (typeof body.anthropicKey === 'string' && body.anthropicKey) {
        repos.settings.set(SETTINGS_ANTHROPIC_KEY, body.anthropicKey);
      }
      if (typeof body.anthropicModel === 'string' && body.anthropicModel) {
        repos.settings.set(SETTINGS_ANTHROPIC_MODEL, body.anthropicModel);
      }
      return reply.send({ data: { ok: true } });
    },
  );

  // ── POST /api/ai/anthropic/test ───────────────────────────────────────
  // Validates an Anthropic API key by making a minimal API call.

  app.post(
    '/ai/anthropic/test',
    async (request: FastifyRequest<{ Body: AnthropicTestBodyType }>, reply: FastifyReply) => {
      const parsed = AnthropicTestBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request' });
      }
      try {
        await anthropicChat(parsed.data.key, ANTHROPIC_MODELS[0]!, [
          { role: 'user', content: 'Hi' },
        ]);
        return reply.send({ data: { valid: true } });
      } catch {
        return reply.send({ data: { valid: false } });
      }
    },
  );

  // ── POST /api/ai/anthropic/chat ───────────────────────────────────────

  app.post(
    '/ai/anthropic/chat',
    async (request: FastifyRequest<{ Body: AnthropicChatBodyType }>, reply: FastifyReply) => {
      const parsed = AnthropicChatBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid request', details: parsed.error.issues });
      }
      const settings = repos.settings.getAll();
      const apiKey = settings[SETTINGS_ANTHROPIC_KEY];
      if (!apiKey) {
        return reply.status(403).send({ error: 'Anthropic API key not configured' });
      }
      const model = parsed.data.model ?? settings[SETTINGS_ANTHROPIC_MODEL] ?? ANTHROPIC_MODELS[0]!;
      const messagesWithSystem = [
        { role: 'system' as const, content: OLLAMA_SYSTEM_PROMPT },
        ...parsed.data.messages,
      ];
      try {
        const text = await anthropicChat(apiKey, model, messagesWithSystem);
        return reply.send({ data: { reply: text } });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Anthropic chat failed';
        return reply.status(500).send({ error: message });
      }
    },
  );
}
