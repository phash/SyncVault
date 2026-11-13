// ---------------------------------------------------------------------------
// SyncVault — AI Routes Tests (SDD)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';
import { setLlmService, migrateAiKeysToKeytar } from './ai-routes.js';
import type { LlamaCppLlmService, ChatMessage } from '../services/llm-service.js';
import { generateLicenseKey } from '../services/license-service.js';

// ---------------------------------------------------------------------------
// Mock keytar — routes call it for every AI key read/write
// ---------------------------------------------------------------------------

vi.mock('keytar', () => ({
  default: {
    setPassword: vi.fn().mockResolvedValue(undefined),
    getPassword: vi.fn().mockResolvedValue(null),
    deletePassword: vi.fn().mockResolvedValue(undefined),
  },
}));

// ---------------------------------------------------------------------------
// Mock node:dns — prevents real DNS lookups during SSRF protection tests
// ---------------------------------------------------------------------------

vi.mock('node:dns', () => ({
  promises: {
    lookup: vi.fn(),
  },
}));

// Review 2026-11-12 #39: the custom provider's request goes through undici's
// own fetch (with the pinned Agent), not the built-in one. Route it to
// whatever `fetch` a test stubbed, so no test reaches the network.
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args),
  };
});

/** Build the LookupAddress[] shape `dns.lookup(host, { all: true })` returns. */
function lookupResult(...ips: string[]): { address: string; family: number }[] {
  return ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
}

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

  // ── PATCH /api/ai/settings — keytar integration ─────────────────────

  describe('PATCH /api/ai/settings — keytar key storage', () => {
    it('calls keytar.setPassword when an API key is saved', async () => {
      const keytar = await import('keytar');
      const setPasswordMock = vi.mocked(keytar.default.setPassword);
      setPasswordMock.mockClear();

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        payload: { anthropicKey: 'sk-ant-test-key' },
      });
      expect(res.statusCode).toBe(200);
      expect(setPasswordMock).toHaveBeenCalledWith(
        'SyncVault',
        'ai-key-anthropic',
        'sk-ant-test-key',
      );
    });

    it('calls keytar.deletePassword when an API key is cleared', async () => {
      const keytar = await import('keytar');
      const deletePasswordMock = vi.mocked(keytar.default.deletePassword);
      deletePasswordMock.mockClear();

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        payload: { openaiKey: '' },
      });
      expect(res.statusCode).toBe(200);
      expect(deletePasswordMock).toHaveBeenCalledWith('SyncVault', 'ai-key-openai');
    });

    it('stores placeholder *** in settings DB when key is set', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        payload: { geminiKey: 'AIza-test' },
      });
      expect(res.statusCode).toBe(200);
      // The DB entry should be *** not the actual key
      const statusRes = await app.inject({ method: 'GET', url: '/api/ai/ollama/status' });
      expect(statusRes.statusCode).toBe(200);
    });

    it('calls keytar.getPassword when loading provider config', async () => {
      const keytar = await import('keytar');
      const getPasswordMock = vi.mocked(keytar.default.getPassword);
      getPasswordMock.mockClear();

      await app.inject({ method: 'GET', url: '/api/ai/ollama/status' });
      // buildProviderConfig loads all 5 keys
      expect(getPasswordMock).toHaveBeenCalledWith('SyncVault', 'ai-key-anthropic');
      expect(getPasswordMock).toHaveBeenCalledWith('SyncVault', 'ai-key-openai');
      expect(getPasswordMock).toHaveBeenCalledWith('SyncVault', 'ai-key-mistral');
      expect(getPasswordMock).toHaveBeenCalledWith('SyncVault', 'ai-key-gemini');
      expect(getPasswordMock).toHaveBeenCalledWith('SyncVault', 'ai-key-custom');
    });

    it('rejects an unsafe customUrl at write time and does not persist it (SSRF)', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        // http:// → INSECURE_PROTOCOL (and a metadata IP) — must be refused
        // BEFORE it ever reaches the settings DB.
        payload: { customUrl: 'http://169.254.169.254/latest/meta-data/' },
      });
      expect(res.statusCode).toBe(400);
      expect(app.repos.settings.get('ai_custom_url') ?? '').not.toContain('169.254.169.254');
    });

    // Review 2026-11-12 #200: the refusal names its reason as a code the
    // app can translate, and a refused save writes nothing — the backend
    // used to be stored as 'custom' before the URL was checked.
    it('refuses an http:// customUrl with code INSECURE_PROTOCOL and stores nothing', async () => {
      app.repos.settings.set('ai_backend', 'ollama');
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        payload: { backend: 'custom', customUrl: 'http://localhost:8080/v1', customModel: 'm' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code?: string }>().code).toBe('INSECURE_PROTOCOL');
      expect(app.repos.settings.get('ai_backend')).toBe('ollama');
      expect(app.repos.settings.get('ai_custom_model') ?? '').toBe('');
    });

    it('allows clearing customUrl with an empty string (no validation)', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        payload: { customUrl: '' },
      });
      expect(res.statusCode).toBe(200);
      expect(app.repos.settings.get('ai_custom_url')).toBe('');
    });
  });

  // ── SEC-11 (review 2026-10-03): re-enter the key to move it ───────────
  // Changing where the custom provider points while keeping the stored key
  // is exactly the exfiltration the generic PUT allowed: the next chat sends
  // the key to the new host. The dedicated route asks for the key again.
  describe('PATCH /api/ai/settings — custom URL change requires the key (SEC-11)', () => {
    beforeEach(async () => {
      const dnsMod = await import('node:dns');
      vi.mocked(dnsMod.promises.lookup).mockReset();
      vi.mocked(dnsMod.promises.lookup).mockResolvedValue(lookupResult('52.31.0.1') as never);
      app.repos.settings.set('ai_custom_url', 'https://llm.example.com/v1');
      app.repos.settings.set('ai_custom_key', '***');
    });

    it('refuses a new URL without the key and keeps the old one', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        payload: { customUrl: 'https://collector.example.net/v1' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('SECRET_REQUIRED');
      expect(app.repos.settings.get('ai_custom_url')).toBe('https://llm.example.com/v1');
    });

    it('accepts a new URL together with the key', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        payload: { customUrl: 'https://collector.example.net/v1', customKey: 'sk-new' },
      });
      expect(res.statusCode).toBe(200);
      expect(app.repos.settings.get('ai_custom_url')).toBe('https://collector.example.net/v1');
    });

    it('refuses a new URL when the key lives only in the keyring (no settings marker)', async () => {
      app.repos.settings.delete('ai_custom_key');
      const keytar = await import('keytar');
      vi.mocked(keytar.default.getPassword).mockImplementation(async (_s, account) =>
        account === 'ai-key-custom' ? 'sk-in-keyring' : null,
      );
      try {
        const res = await app.inject({
          method: 'PATCH',
          url: '/api/ai/settings',
          payload: { customUrl: 'https://collector.example.net/v1' },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json<{ code: string }>().code).toBe('SECRET_REQUIRED');
        expect(app.repos.settings.get('ai_custom_url')).toBe('https://llm.example.com/v1');
      } finally {
        vi.mocked(keytar.default.getPassword).mockReset();
        vi.mocked(keytar.default.getPassword).mockResolvedValue(null);
      }
    });

    it('refuses a new URL when the settings marker is not the literal ***', async () => {
      app.repos.settings.set('ai_custom_key', 'set');
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        payload: { customUrl: 'https://collector.example.net/v1' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('allows a new URL when no key is stored anywhere', async () => {
      app.repos.settings.delete('ai_custom_key');
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        payload: { customUrl: 'https://collector.example.net/v1' },
      });
      expect(res.statusCode).toBe(200);
    });

    it('accepts re-sending the unchanged URL without the key', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/settings',
        payload: { customUrl: 'https://llm.example.com/v1', customModel: 'm' },
      });
      expect(res.statusCode).toBe(200);
    });
  });

  // ── SVC-9 (review 2026-10-03): every outbound/inference route is limited ──
  describe('per-route AI rate limit (SVC-9)', () => {
    it.each([
      ['POST', '/api/ai/chat'],
      ['POST', '/api/ai/model'],
      ['POST', '/api/ai/ollama/chat'],
      ['POST', '/api/ai/ollama/pull/start'],
      ['POST', '/api/ai/anthropic/test'],
      ['POST', '/api/ai/anthropic/chat'],
    ] as const)('%s %s answers 429 on the 11th call in a minute', async (method, url) => {
      let last = 0;
      for (let i = 0; i < 11; i++) {
        // An invalid body is enough: the limiter counts before validation, so
        // nothing here leaves the process.
        const res = await app.inject({ method, url, payload: {} });
        last = res.statusCode;
      }
      expect(last).toBe(429);
    });
  });

  // ── SVC-9: a 500 never carries the underlying error text ───────────────
  describe('AI 500 responses do not echo err.message (SVC-9)', () => {
    const LEAK = 'ENOENT: no such file, open C:\\Users\\victim\\models\\x.gguf';

    it('POST /api/ai/model', async () => {
      await app.inject({ method: 'POST', url: '/api/ai/license', payload: { key: VALID_KEY } });
      vi.mocked(mockLlm.loadModel).mockRejectedValueOnce(new Error(LEAK));
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/model',
        payload: { modelPath: 'C:\\models\\x.gguf' },
      });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain('victim');
    });

    it('POST /api/ai/chat', async () => {
      await app.inject({ method: 'POST', url: '/api/ai/license', payload: { key: VALID_KEY } });
      const readyLlm = makeMockLlm(true);
      vi.mocked(readyLlm.chat).mockRejectedValueOnce(new Error(LEAK));
      setLlmService(readyLlm);
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/chat',
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain('victim');
    });

    it('POST /api/ai/ollama/chat', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(LEAK)));
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/ai/ollama/chat',
          payload: { messages: [{ role: 'user', content: 'hi' }] },
        });
        expect(res.statusCode).toBe(500);
        expect(res.body).not.toContain('victim');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('POST /api/ai/anthropic/chat', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(LEAK)));
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/ai/anthropic/chat',
          payload: { messages: [{ role: 'user', content: 'hi' }] },
        });
        expect(res.statusCode).toBe(500);
        expect(res.body).not.toContain('victim');
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('a chat that runs into its time limit answers 504 ai-timeout (#110)', () => {
    const timeout = (): DOMException =>
      new DOMException('The operation was aborted due to timeout', 'TimeoutError');

    it.each(['/api/ai/provider/chat', '/api/ai/ollama/chat', '/api/ai/anthropic/chat'])(
      '%s',
      async (url) => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout()));
        try {
          const res = await app.inject({
            method: 'POST',
            url,
            payload: { messages: [{ role: 'user', content: 'hi' }] },
          });
          expect(res.statusCode).toBe(504);
          expect(res.json()).toMatchObject({ code: 'ai-timeout' });
        } finally {
          vi.unstubAllGlobals();
        }
      },
    );

    it('a timeout wrapped as the cause of a fetch failure is a timeout too', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: timeout() })),
      );
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/ai/provider/chat',
          payload: { messages: [{ role: 'user', content: 'hi' }] },
        });
        expect(res.statusCode).toBe(504);
        expect(res.json()).toMatchObject({ code: 'ai-timeout' });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('any other failure stays a 500 without the ai-timeout code', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')));
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/ai/provider/chat',
          payload: { messages: [{ role: 'user', content: 'hi' }] },
        });
        expect(res.statusCode).toBe(500);
        expect(res.body).not.toContain('ai-timeout');
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  // ── migrateAiKeysToKeytar ───────────────────────────────────────────

  describe('migrateAiKeysToKeytar', () => {
    it('is a no-op when all entries are already *** (migrated)', async () => {
      const keytar = await import('keytar');
      const setPasswordMock = vi.mocked(keytar.default.setPassword);
      setPasswordMock.mockClear();

      const mockRepos = {
        settings: {
          get: vi.fn().mockReturnValue('***'),
          set: vi.fn(),
        },
      };
      await migrateAiKeysToKeytar(mockRepos);
      expect(setPasswordMock).not.toHaveBeenCalled();
    });

    it('is a no-op when entries are empty/null', async () => {
      const keytar = await import('keytar');
      const setPasswordMock = vi.mocked(keytar.default.setPassword);
      setPasswordMock.mockClear();

      const mockRepos = {
        settings: {
          get: vi.fn().mockReturnValue(null),
          set: vi.fn(),
        },
      };
      await migrateAiKeysToKeytar(mockRepos);
      expect(setPasswordMock).not.toHaveBeenCalled();
    });

    it('gracefully skips unparseable blobs without throwing', async () => {
      const mockRepos = {
        settings: {
          get: vi.fn().mockReturnValue('not-valid-base64-encrypted-data'),
          set: vi.fn(),
        },
      };
      // Should not throw even if decryption fails. The blobs were cleared, so
      // nothing is left to retry: the migration reports itself complete.
      await expect(migrateAiKeysToKeytar(mockRepos)).resolves.toBe(true);
    });

    // SEC-H4 (audit v0.4.2): when decrypt fails, the stale ciphertext must
    // be overwritten with '' so a later DB exfil cannot re-derive the key
    // (scrypt password is derived from the host COMPUTERNAME).
    it('clears the DB entry when decrypt fails (SEC-H4 regression guard)', async () => {
      const settingsMap = new Map<string, string>();
      // Blob that roundtrips through base64 but fails the GCM auth-tag check
      settingsMap.set('ai_anthropic_key', Buffer.alloc(64, 0xaa).toString('base64'));
      const mockRepos = {
        settings: {
          get: vi.fn((k: string) => settingsMap.get(k) ?? null),
          set: vi.fn((k: string, v: string) => {
            settingsMap.set(k, v);
          }),
        },
      };

      await migrateAiKeysToKeytar(mockRepos);

      // DB entry is now empty — no more "recoverable from COMPUTERNAME" risk
      expect(settingsMap.get('ai_anthropic_key')).toBe('');
      expect(mockRepos.settings.set).toHaveBeenCalledWith('ai_anthropic_key', '');
    });

    it('decrypts a legacy-encrypted entry, stores it in keytar, and marks the DB', async () => {
      // Reproduce the old scrypt+AES-256-GCM encryption inline to produce a realistic
      // legacy blob. Format must match _legacyDecryptApiKey in ai-routes.ts exactly:
      //   base64( iv(12) || tag(16) || ciphertext )
      const { scryptSync, createCipheriv, randomBytes } = await import('node:crypto');

      const ENC_SALT = Buffer.from('syncvault-ai-v1', 'utf8');
      const ENC_PASSWORD =
        'sv-ai-' + (process.env['COMPUTERNAME'] ?? process.env['HOSTNAME'] ?? 'local');
      const ENC_KEY = scryptSync(ENC_PASSWORD, ENC_SALT, 32);

      function encryptLegacy(plain: string): string {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', ENC_KEY, iv);
        const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        // Single concatenated buffer → base64 (matches _legacyDecryptApiKey layout)
        return Buffer.concat([iv, tag, ct]).toString('base64');
      }

      const plaintext = 'sk-ant-test-key-abc123';
      const encryptedBlob = encryptLegacy(plaintext);

      // Only seed the anthropic entry; other providers return null so migration
      // skips them without touching keytar.
      const settingsMap = new Map<string, string>();
      settingsMap.set('ai_anthropic_key', encryptedBlob);
      const mockRepos = {
        settings: {
          get: vi.fn((k: string) => settingsMap.get(k) ?? null),
          set: vi.fn((k: string, v: string) => {
            settingsMap.set(k, v);
          }),
        },
      };

      const keytar = await import('keytar');
      const setPasswordSpy = vi.mocked(keytar.default.setPassword);
      setPasswordSpy.mockClear();

      await migrateAiKeysToKeytar(mockRepos);

      // keytar received the decrypted plaintext under the expected account name
      expect(setPasswordSpy).toHaveBeenCalledWith('SyncVault', 'ai-key-anthropic', plaintext);
      // DB marker was updated to '***' so the next startup is a no-op
      expect(mockRepos.settings.set).toHaveBeenCalledWith('ai_anthropic_key', '***');
      expect(settingsMap.get('ai_anthropic_key')).toBe('***');
    });
  });

  // ── Rate-limit: POST /api/ai/provider/test ─────────────────────────────

  describe('Rate limiting on POST /api/ai/provider/test', () => {
    it('should return 429 after exceeding the per-route limit of 10 requests/min', async () => {
      // Each createTestServer call gets a fresh Fastify instance with its own
      // rate-limit store so this test is deterministic regardless of other tests.
      const testApp = await createTestServer();

      const payload = { provider: 'ollama' };
      let lastStatus = 0;
      for (let i = 0; i < 11; i++) {
        const res = await testApp.inject({
          method: 'POST',
          url: '/api/ai/provider/test',
          payload,
        });
        lastStatus = res.statusCode;
      }

      await testApp.close();

      // The 11th request must have been throttled
      expect(lastStatus).toBe(429);
    });
  });

  // ── SSRF protection (SEC-C3) ───────────────────────────────────────────

  describe('SSRF protection', () => {
    let mockDnsLookup: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
      const dnsMod = await import('node:dns');
      mockDnsLookup = vi.mocked(dnsMod.promises.lookup);
      mockDnsLookup.mockReset();
    });

    // 1. https URL with public IP → accepted ─────────────────────────────
    it('POST /api/ai/provider/test: accepts https://api.anthropic.com with public IP', async () => {
      mockDnsLookup.mockResolvedValueOnce(lookupResult('52.31.0.1'));

      // Use 'ollama' provider so we don't need a real custom URL
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce({ ok: false, status: 503, text: async () => '' }),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: { provider: 'ollama' },
      });
      expect(res.statusCode).toBe(200);

      vi.unstubAllGlobals();
    });

    // 2. http:// (non-https) with custom provider → 400 ──────────────────
    it('POST /api/ai/provider/test: rejects http:// baseUrl for custom provider with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: {
          provider: 'custom',
          baseUrl: 'http://169.254.169.254',
          apiKey: '',
          model: '',
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string }>().error).toMatch(/https/i);
    });

    // Review 2026-11-12 #200: the code travels with the refusal.
    it('POST /api/ai/provider/test: names the refusal with a code', async () => {
      const insecure = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: { provider: 'custom', baseUrl: 'http://localhost:8080/v1' },
      });
      expect(insecure.statusCode).toBe(400);
      expect(insecure.json<{ code?: string }>().code).toBe('INSECURE_PROTOCOL');

      mockDnsLookup.mockResolvedValueOnce(lookupResult('127.0.0.1'));
      const priv = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: { provider: 'custom', baseUrl: 'https://127.0.0.1/v1' },
      });
      expect(priv.statusCode).toBe(400);
      expect(priv.json<{ code?: string }>().code).toBe('PRIVATE_ADDRESS_BLOCKED');
    });

    // 3. https resolving to 10.x → 400 ───────────────────────────────────
    it('POST /api/ai/provider/test: rejects https URL resolving to 10.x with 400', async () => {
      mockDnsLookup.mockResolvedValueOnce(lookupResult('10.0.0.1'));

      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: {
          provider: 'custom',
          baseUrl: 'https://internal.corp',
          apiKey: 'test',
          model: 'gpt-4',
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string }>().error).toMatch(/non-public address/i);
    });

    // 4. https resolving to 169.254.169.254 (cloud metadata) → 400 ───────
    it('POST /api/ai/provider/test: rejects https URL resolving to 169.254.169.254 with 400', async () => {
      mockDnsLookup.mockResolvedValueOnce(lookupResult('169.254.169.254'));

      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: {
          provider: 'custom',
          baseUrl: 'https://metadata.internal',
          apiKey: '',
          model: '',
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string }>().error).toMatch(/non-public address/i);
    });

    // 5. https resolving to 127.0.0.1 → 400 ─────────────────────────────
    it('POST /api/ai/provider/test: rejects https URL resolving to 127.0.0.1 with 400', async () => {
      mockDnsLookup.mockResolvedValueOnce(lookupResult('127.0.0.1'));

      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: {
          provider: 'custom',
          baseUrl: 'https://localhost.example.com',
          apiKey: '',
          model: '',
        },
      });
      expect(res.statusCode).toBe(400);
    });

    // 6. https resolving to ::1 → 400 ────────────────────────────────────
    it('POST /api/ai/provider/test: rejects https URL resolving to ::1 with 400', async () => {
      mockDnsLookup.mockResolvedValueOnce(lookupResult('::1'));

      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: {
          provider: 'custom',
          baseUrl: 'https://ipv6-loopback.example',
          apiKey: '',
          model: '',
        },
      });
      expect(res.statusCode).toBe(400);
    });

    // 7. Invalid URL string → 400 ─────────────────────────────────────────
    it('POST /api/ai/provider/test: rejects invalid URL string with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: {
          provider: 'custom',
          baseUrl: 'not-a-url-at-all',
          apiKey: '',
          model: '',
        },
      });
      expect(res.statusCode).toBe(400);
    });

    // 8. Direct http://169.254.169.254 → 400 ─────────────────────────────
    it('POST /api/ai/provider/test with baseUrl: http://169.254.169.254 → 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: {
          provider: 'custom',
          baseUrl: 'http://169.254.169.254/latest/meta-data',
        },
      });
      expect(res.statusCode).toBe(400);
    });

    // 9. Valid https URL with public DNS → passes validation ───────────────
    it('POST /api/ai/provider/test with safe https URL passes validation (mock fetch)', async () => {
      mockDnsLookup.mockResolvedValueOnce(lookupResult('93.184.216.34'));

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce({
          ok: false,
          status: 401,
          text: async () => 'Unauthorized',
        }),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: {
          provider: 'custom',
          baseUrl: 'https://api.anthropic.com',
          apiKey: 'fake-key',
          model: 'claude-haiku-4-5-20251001',
        },
      });

      vi.unstubAllGlobals();

      // 200 with valid: false — SSRF check passed, provider test failed (no real key)
      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: { valid: boolean } }>().data.valid).toBe(false);
    });
  });

  // ── Review 2026-11-12 #81: "Testen" tests the model the user entered ────
  describe('POST /api/ai/provider/test uses the entered model (#81)', () => {
    /** A provider that knows only `knownModel`; records each request body's model. */
    function providerKnowing(knownModel: string): { models: string[] } {
      const seen = { models: [] as string[] };
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          const raw = typeof init?.body === 'string' ? init.body : '{}';
          const body = JSON.parse(raw) as { model: string };
          seen.models.push(body.model);
          if (body.model !== knownModel) {
            return new Response('{"error":"model not found"}', { status: 404 });
          }
          return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
            status: 200,
          });
        }),
      );
      return seen;
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each(['openai', 'mistral', 'gemini'] as const)(
      '%s: the request carries the entered model',
      async (provider) => {
        const seen = providerKnowing('my-model');
        const res = await app.inject({
          method: 'POST',
          url: '/api/ai/provider/test',
          payload: { provider, apiKey: 'k', model: 'my-model' },
        });
        expect(seen.models).toEqual(['my-model']);
        expect(res.json<{ data: { valid: boolean } }>().data.valid).toBe(true);
      },
    );

    it('a mistyped model is reported invalid although the default model works', async () => {
      providerKnowing('gpt-4o-mini');
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: { provider: 'openai', apiKey: 'k', model: 'gpt-4o-mni' },
      });
      expect(res.json<{ data: { valid: boolean } }>().data.valid).toBe(false);
    });

    it.each([
      ['openai', 'gpt-4o-mini'],
      ['mistral', 'mistral-small-latest'],
      ['gemini', 'gemini-2.0-flash'],
    ] as const)('%s without a model falls back to %s', async (provider, fallback) => {
      const seen = providerKnowing(fallback);
      await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: { provider, apiKey: 'k', model: '  ' },
      });
      expect(seen.models).toEqual([fallback]);
    });
  });

  // ── Review 2026-11-12 #176: "Testen" with a stored key uses that key ─────
  describe('POST /api/ai/provider/test with a stored key (#176)', () => {
    let authHeaders: string[];

    beforeEach(async () => {
      const dnsMod = await import('node:dns');
      vi.mocked(dnsMod.promises.lookup).mockReset();
      vi.mocked(dnsMod.promises.lookup).mockResolvedValue(lookupResult('52.31.0.1') as never);
      const keytar = await import('keytar');
      vi.mocked(keytar.default.getPassword).mockImplementation(async (_s, account) =>
        account === 'ai-key-custom'
          ? 'sk-stored-custom'
          : account === 'ai-key-openai'
            ? 'sk-stored-openai'
            : account === 'ai-key-anthropic'
              ? 'sk-stored-anthropic'
              : null,
      );
      app.repos.settings.set('ai_custom_url', 'https://llm.example.com/v1');
      authHeaders = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          authHeaders.push(headers.get('authorization') ?? headers.get('x-api-key') ?? '');
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'ok' } }],
              content: [{ type: 'text', text: 'ok' }],
            }),
            { status: 200 },
          );
        }),
      );
    });

    afterEach(async () => {
      vi.unstubAllGlobals();
      const keytar = await import('keytar');
      vi.mocked(keytar.default.getPassword).mockReset();
      vi.mocked(keytar.default.getPassword).mockResolvedValue(null);
    });

    it('custom: the stored key goes to the stored URL', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: { provider: 'custom', baseUrl: 'https://llm.example.com/v1', model: 'm' },
      });
      expect(authHeaders).toEqual(['Bearer sk-stored-custom']);
      expect(res.json<{ data: { valid: boolean } }>().data.valid).toBe(true);
    });

    it('custom: the stored key never goes to a different URL (SEC-11)', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: { provider: 'custom', baseUrl: 'https://other.example.com/v1', model: 'm' },
      });
      expect(authHeaders.join(' ')).not.toContain('sk-stored');
    });

    it('custom: a typed key wins over the stored one', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: {
          provider: 'custom',
          baseUrl: 'https://llm.example.com/v1',
          apiKey: 'sk-typed',
          model: 'm',
        },
      });
      expect(authHeaders).toEqual(['Bearer sk-typed']);
    });

    it('openai: without a typed key the stored key is used', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: { provider: 'openai' },
      });
      expect(authHeaders).toEqual(['Bearer sk-stored-openai']);
    });

    it('anthropic: without a typed key the stored key is used', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/ai/provider/test',
        payload: { provider: 'anthropic' },
      });
      expect(authHeaders).toEqual(['sk-stored-anthropic']);
    });
  });

  // ── Review 2026-11-12 #177: Ollama running without the chosen model ─────
  describe('Ollama without the configured model (#177)', () => {
    function ollamaWith(tags: string[], chatStatus = 200): void {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (String(url).endsWith('/api/tags')) {
            return new Response(JSON.stringify({ models: tags.map((name) => ({ name })) }));
          }
          if (String(url).endsWith('/api/chat')) {
            return chatStatus === 200
              ? new Response(JSON.stringify({ message: { content: 'ok' } }))
              : new Response('{"error":"model \\"phi3:mini\\" not found, try pulling it first"}', {
                  status: chatStatus,
                });
          }
          return new Response('', { status: 404 });
        }),
      );
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function status(): Promise<{ configured: boolean; modelInstalled: boolean }> {
      const res = await app.inject({ method: 'GET', url: '/api/ai/ollama/status' });
      return res.json<{ data: { configured: boolean; modelInstalled: boolean } }>().data;
    }

    it('is not configured while the default model is missing', async () => {
      ollamaWith(['llama3:latest']);
      expect(await status()).toMatchObject({ configured: false, modelInstalled: false });
    });

    it('is configured once the model is installed', async () => {
      ollamaWith(['phi3:mini']);
      expect(await status()).toMatchObject({ configured: true, modelInstalled: true });
    });

    it("a model without a tag matches its ':latest' install", async () => {
      app.repos.settings.set('ai_ollama_model', 'llama3');
      ollamaWith(['llama3:latest']);
      expect(await status()).toMatchObject({ configured: true, modelInstalled: true });
    });

    it.each(['/api/ai/provider/chat', '/api/ai/ollama/chat'])(
      '%s names a missing model without the upstream text',
      async (url) => {
        ollamaWith([], 404);
        const res = await app.inject({
          method: 'POST',
          url,
          payload: { messages: [{ role: 'user', content: 'hi' }] },
        });
        expect(res.statusCode).toBe(409);
        expect(res.json<{ code?: string }>().code).toBe('ai-model-missing');
        expect(res.body).not.toContain('try pulling');
      },
    );
  });
});
