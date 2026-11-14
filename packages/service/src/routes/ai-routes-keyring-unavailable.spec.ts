// ---------------------------------------------------------------------------
// SyncVault — AI routes when the OS keyring module cannot be loaded
// ---------------------------------------------------------------------------
// Review 2026-11-12 #103: `ai-routes.ts` imported the native `keytar` module
// statically. On a Linux system without libsecret the import of the whole
// service failed, so the app could not start at all — although the keyring is
// only needed to store an optional AI key.
//
// Own file: ai-routes.spec.ts mocks keytar with a working object.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

const DLOPEN_MESSAGE =
  'libsecret-1.so.0: cannot open shared object file: /opt/SyncVault/resources/keytar.node';

vi.mock('keytar', () => {
  throw new Error(DLOPEN_MESSAGE);
});

// Ollama is not running in tests; keep the status route off the network.
vi.mock('../services/ollama-service.js', () => ({
  isOllamaRunning: vi.fn().mockResolvedValue(false),
  listOllamaModels: vi.fn().mockResolvedValue([]),
  pullOllamaModel: vi.fn(),
  ollamaChat: vi.fn(),
}));

/** The pre-0.2.0 storage format `migrateAiKeysToKeytar` reads. */
function legacyEncrypt(plain: string): string {
  const password = 'sv-ai-' + (process.env['COMPUTERNAME'] ?? process.env['HOSTNAME'] ?? 'local');
  const key = scryptSync(password, Buffer.from('syncvault-ai-v1', 'utf8'), 32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

describe('AI routes without a loadable keyring module', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const { createTestServer } = await import('../test-helpers.js');
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  it('the service starts and serves the rest of the API', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/jobs' });
    expect(res.statusCode).toBe(200);
  });

  it('saving an AI key answers 503 keyring-unavailable, without a path', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/ai/settings',
      payload: { backend: 'anthropic', anthropicKey: 'sk-ant-secret' },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json<{ code: string }>().code).toBe('keyring-unavailable');
    expect(res.body).not.toContain('libsecret');
    expect(res.body).not.toContain('/opt/');
    expect(res.body).not.toContain('sk-ant-secret');
  });

  it('a refused save changes nothing — no "key is set" marker, no other field', async () => {
    await app.inject({
      method: 'PATCH',
      url: '/api/ai/settings',
      payload: { backend: 'anthropic', anthropicKey: 'sk-ant-secret' },
    });
    expect(app.repos.settings.get('ai_anthropic_key') ?? '').toBe('');
    expect(app.repos.settings.get('ai_backend') ?? '').not.toBe('anthropic');
  });

  it('settings without a key are still saved', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/ai/settings',
      payload: { backend: 'ollama', ollamaModel: 'llama3' },
    });
    expect(res.statusCode).toBe(200);
    expect(app.repos.settings.get('ai_backend')).toBe('ollama');
  });

  it('reading the AI status still works and reports no key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/ai/ollama/status' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('libsecret');
  });

  it('the custom-URL guard stays closed: an unreadable keyring cannot prove "no key"', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/ai/settings',
      payload: { customUrl: 'https://example.com/v1' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('SECRET_REQUIRED');
  });
});

describe('migrateAiKeysToKeytar without a loadable keyring module', () => {
  it('leaves the stored key untouched and reports that it is not done', async () => {
    const { migrateAiKeysToKeytar } = await import('./ai-routes.js');
    const stored = legacyEncrypt('sk-legacy');
    const rows = new Map<string, string>([['ai_anthropic_key', stored]]);
    const repos = {
      settings: {
        get: (key: string): string | null => rows.get(key) ?? null,
        set: vi.fn((key: string, value: string): void => {
          rows.set(key, value);
        }),
      },
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const complete = await migrateAiKeysToKeytar(repos, logger);

    expect(complete).toBe(false);
    // Not '***' (that would claim a key the keyring never got) and not ''
    // (that would throw the user's key away).
    expect(rows.get('ai_anthropic_key')).toBe(stored);
    expect(repos.settings.set).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('reports done when nothing is pending', async () => {
    const { migrateAiKeysToKeytar } = await import('./ai-routes.js');
    const repos = { settings: { get: (): string | null => null, set: vi.fn() } };
    expect(await migrateAiKeysToKeytar(repos)).toBe(true);
  });
});
