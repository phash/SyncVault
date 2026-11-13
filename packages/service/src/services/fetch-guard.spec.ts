// ---------------------------------------------------------------------------
// SyncVault — assertFetchOk unit tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { assertFetchOk, readCappedText } from './fetch-guard.js';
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

// Review 2026-11-12 #178: provider bodies were read without a size cap — a
// multi-MB error page went whole into the error message and the log, and an
// endless success body was buffered in the process that runs the syncs.
describe('capped body reads (#178)', () => {
  /** A stream of `chunkBytes` chunks; `total` undefined = endless. */
  function countingStream(
    chunkBytes: number,
    total?: number,
  ): { stream: ReadableStream<Uint8Array>; pulls: () => number; cancelled: () => boolean } {
    let pulls = 0;
    let sent = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (total !== undefined && sent >= total) {
          controller.close();
          return;
        }
        sent += chunkBytes;
        controller.enqueue(new Uint8Array(chunkBytes).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    return { stream, pulls: () => pulls, cancelled: () => cancelled };
  }

  it('a 1 MB error page becomes a short excerpt that keeps the status', async () => {
    const res = new Response('x'.repeat(1024 * 1024), { status: 502 });
    const err = await assertFetchOk(res, {
      readBody: true,
      buildMessage: (s, b) => `Provider API error ${s}: ${b}`,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiProviderError);
    expect((err as AiProviderError).status).toBe(502);
    expect((err as Error).message.length).toBeLessThan(5 * 1024);
    expect((err as Error).message).toMatch(/…$/);
  });

  it('an endless error body is read only up to the excerpt', async () => {
    const body = countingStream(64 * 1024);
    const res = new Response(body.stream, { status: 500 });
    await expect(
      assertFetchOk(res, { readBody: true, buildMessage: (s, b) => `${s} ${b}` }),
    ).rejects.toBeInstanceOf(AiProviderError);
    expect(body.pulls()).toBeLessThanOrEqual(3);
    expect(body.cancelled()).toBe(true);
  });

  it('readCappedText refuses a declared Content-Length above the cap before reading', async () => {
    const body = countingStream(1024);
    const res = new Response(body.stream, {
      status: 200,
      headers: { 'content-length': String(10 * 1024 * 1024) },
    });
    await expect(readCappedText(res, 1024 * 1024)).rejects.toThrow(/too large/i);
    expect(body.cancelled()).toBe(true);
    // The stream may prime one pull on construction; no body was consumed.
    expect(body.pulls()).toBeLessThanOrEqual(1);
  });

  it('readCappedText stops an endless body at the cap and cancels it', async () => {
    const body = countingStream(64 * 1024);
    const res = new Response(body.stream, { status: 200 });
    await expect(readCappedText(res, 2 * 1024 * 1024)).rejects.toThrow(/too large/i);
    expect(body.pulls()).toBeLessThan((2 * 1024 * 1024) / (64 * 1024) + 3);
    expect(body.cancelled()).toBe(true);
  });

  it('readCappedText returns a body within the cap, multi-byte characters intact', async () => {
    const res = new Response('Grüße ✓', { status: 200 });
    await expect(readCappedText(res, 1024)).resolves.toBe('Grüße ✓');
  });
});
