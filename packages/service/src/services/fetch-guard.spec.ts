// ---------------------------------------------------------------------------
// SyncVault — assertFetchOk unit tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { assertFetchOk } from './fetch-guard.js';
import { AiProviderError } from '../service-errors.js';

function makeResponse(opts: {
  ok: boolean;
  status: number;
  body?: string;
  bodyThrows?: boolean;
}): Response {
  return {
    ok: opts.ok,
    status: opts.status,
    text: opts.bodyThrows
      ? () => Promise.reject(new Error('stream error'))
      : () => Promise.resolve(opts.body ?? ''),
  } as unknown as Response;
}

describe('assertFetchOk', () => {
  it('returns the same response unchanged when ok', async () => {
    const res = makeResponse({ ok: true, status: 200 });
    await expect(assertFetchOk(res, { buildMessage: () => 'nope' })).resolves.toBe(res);
  });

  it('does NOT read the body for an ok response', async () => {
    let textCalled = false;
    const res = {
      ok: true,
      status: 200,
      text: () => {
        textCalled = true;
        return Promise.resolve('x');
      },
    } as unknown as Response;
    await assertFetchOk(res, { readBody: true, buildMessage: () => 'nope' });
    expect(textCalled).toBe(false);
  });

  it('throws AiProviderError carrying the upstream status', async () => {
    const res = makeResponse({ ok: false, status: 503 });
    await expect(assertFetchOk(res, { buildMessage: (s) => `boom ${s}` })).rejects.toBeInstanceOf(
      AiProviderError,
    );
    try {
      await assertFetchOk(res, { buildMessage: (s) => `boom ${s}` });
    } catch (err) {
      expect((err as AiProviderError).status).toBe(503);
      expect((err as AiProviderError).code).toBe('AI_PROVIDER_ERROR');
    }
  });

  it('omits the body when readBody is false (default)', async () => {
    const res = makeResponse({ ok: false, status: 500, body: 'SECRET' });
    try {
      await assertFetchOk(res, { buildMessage: (s) => `Ollama chat failed: ${s}` });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toBe('Ollama chat failed: 500');
    }
  });

  it('includes the body when readBody is true', async () => {
    const res = makeResponse({ ok: false, status: 401, body: 'unauthorized' });
    try {
      await assertFetchOk(res, {
        readBody: true,
        buildMessage: (s, b) => `Provider API error ${s}: ${b}`,
      });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toBe('Provider API error 401: unauthorized');
    }
  });

  it('falls back to bodyFallback when the body read rejects', async () => {
    const res = makeResponse({ ok: false, status: 500, bodyThrows: true });
    try {
      await assertFetchOk(res, {
        readBody: true,
        bodyFallback: 'API error',
        buildMessage: (s, b) => `Provider API error ${s}: ${b}`,
      });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toBe('Provider API error 500: API error');
    }
  });

  it('reads the body at most once', async () => {
    let textCalls = 0;
    const res = {
      ok: false,
      status: 500,
      text: () => {
        textCalls += 1;
        return Promise.resolve('body');
      },
    } as unknown as Response;
    try {
      await assertFetchOk(res, { readBody: true, buildMessage: (s, b) => `${s} ${b}` });
    } catch {
      // expected
    }
    expect(textCalls).toBe(1);
  });
});
