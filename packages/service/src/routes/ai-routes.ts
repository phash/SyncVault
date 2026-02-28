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
}
