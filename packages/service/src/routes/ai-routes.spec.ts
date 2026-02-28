// ---------------------------------------------------------------------------
// SyncVault — AI Routes Tests (SDD)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';
import { setLlmService } from './ai-routes.js';
import type { LlamaCppLlmService, ChatMessage } from '../services/llm-service.js';
import { generateLicenseKey } from '../services/license-service.js';

// ---------------------------------------------------------------------------
// Mock LLM service
// ---------------------------------------------------------------------------

function makeMockLlm(ready = false): LlamaCppLlmService {
  return {
    isReady: vi.fn().mockReturnValue(ready),
    getModelPath: vi.fn().mockReturnValue(ready ? '/models/test.gguf' : null),
    loadModel: vi.fn().mockResolvedValue(undefined),
    unload: vi.fn().mockResolvedValue(undefined),
    chat: vi.fn().mockResolvedValue('{"name":"Test Job"}'),
  } as unknown as LlamaCppLlmService;
}

// Generate a real valid key for use in tests
const VALID_KEY = generateLicenseKey('TESTPAYLOAD12345'.slice(0, 15));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AI Routes', () => {
  let app: FastifyInstance;
  let mockLlm: LlamaCppLlmService;

  beforeEach(async () => {
    mockLlm = makeMockLlm(false);
    setLlmService(mockLlm);
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/ai/status ──────────────────────────────────────────────

  describe('GET /api/ai/status', () => {
    it('returns unlicensed status by default', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/ai/status' });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { licensed: boolean; modelLoaded: boolean } }>();
      expect(body.data.licensed).toBe(false);
      expect(body.data.modelLoaded).toBe(false);
    });

    it('returns licensed=true after valid key activation', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/ai/license',
        payload: { key: VALID_KEY },
      });
      const res = await app.inject({ method: 'GET', url: '/api/ai/status' });
      const body = res.json<{ data: { licensed: boolean } }>();
      expect(body.data.licensed).toBe(true);
    });
  });

  // ── POST /api/ai/license ────────────────────────────────────────────

  describe('POST /api/ai/license', () => {
    it('activates a valid license key', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/license',
        payload: { key: VALID_KEY },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { activated: boolean } }>();
      expect(body.data.activated).toBe(true);
    });

    it('rejects an invalid license key with 422', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/license',
        payload: { key: 'AAAAA-BBBBB-CCCCC-DDDDD' },
      });
      expect(res.statusCode).toBe(422);
      expect(res.json<{ error: string }>().error).toMatch(/invalid license/i);
    });

    it('rejects malformed key with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/license',
        payload: { key: '' },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // ── POST /api/ai/chat ───────────────────────────────────────────────

  describe('POST /api/ai/chat', () => {
    it('returns 403 without a license', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/chat',
        payload: { messages: [{ role: 'user', content: 'Hello' }] },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 503 when licensed but no model configured', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/ai/license',
        payload: { key: VALID_KEY },
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/chat',
        payload: { messages: [{ role: 'user', content: 'Hello' }] },
      });
      expect(res.statusCode).toBe(503);
    });

    it('returns chat reply when licensed and model ready', async () => {
      // Activate license
      await app.inject({
        method: 'POST',
        url: '/api/ai/license',
        payload: { key: VALID_KEY },
      });

      // Replace LLM service with a ready mock
      const readyLlm = makeMockLlm(true);
      setLlmService(readyLlm);

      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/chat',
        payload: {
          messages: [{ role: 'user', content: 'Create a daily backup of C:\\Users' }],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { reply: string } }>();
      expect(typeof body.data.reply).toBe('string');
      expect(readyLlm.chat).toHaveBeenCalledOnce();
    });

    it('passes all messages to the llm service', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/ai/license',
        payload: { key: VALID_KEY },
      });
      const readyLlm = makeMockLlm(true);
      setLlmService(readyLlm);

      const messages: ChatMessage[] = [
        { role: 'user', content: 'Back up my documents' },
        { role: 'assistant', content: 'Where should I back them up?' },
        { role: 'user', content: 'To D:\\Backup' },
      ];

      await app.inject({
        method: 'POST',
        url: '/api/ai/chat',
        payload: { messages },
      });

      expect(readyLlm.chat).toHaveBeenCalledWith(messages);
    });

    it('returns 400 for empty messages array', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/ai/license',
        payload: { key: VALID_KEY },
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/chat',
        payload: { messages: [] },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // ── POST /api/ai/model ──────────────────────────────────────────────

  describe('POST /api/ai/model', () => {
    it('returns 403 without a license', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/model',
        payload: { modelPath: 'C:\\models\\llama.gguf' },
      });
      expect(res.statusCode).toBe(403);
    });

    it('loads model and returns success when licensed', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/ai/license',
        payload: { key: VALID_KEY },
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/model',
        payload: { modelPath: 'C:\\models\\llama.gguf' },
      });
      expect(res.statusCode).toBe(200);
      expect(mockLlm.loadModel).toHaveBeenCalledWith('C:\\models\\llama.gguf');
    });
  });
});
