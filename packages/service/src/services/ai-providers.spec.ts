// ---------------------------------------------------------------------------
// SyncVault — AI provider HTTP calls
// ---------------------------------------------------------------------------
// Review 2026-11-12 #39: the custom provider's pinned undici@8 Agent was
// handed to the built-in fetch. In the packaged app that is Electron's Node
// 24 with undici 7 inside, which drives the dispatcher with legacy handlers
// that undici 8 refuses — every custom-provider call failed. Specs passed
// only because the dev host runs Node 26.
//
// Review 2026-11-12 #110: OpenAI-compatible chats were cut off after 10 s,
// while Anthropic calls had no timeout and no `redirect: 'error'` at all.
// ---------------------------------------------------------------------------

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  AI_CHAT_TIMEOUT_MS,
  AI_MAX_RESPONSE_BYTES,
  AI_TEST_TIMEOUT_MS,
  SYNCVAULT_SYSTEM_PROMPT,
  anthropicProviderChat,
  openAiCompatibleChat,
  testAnthropicProvider,
  testOpenAiCompatible,
} from './ai-providers.js';
import { createPinnedDispatcher } from '../routes/url-safety.js';

function okJson(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('custom provider through the pinned dispatcher (#39)', () => {
  it('never hands the dispatcher to the built-in fetch, and the call works', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    // The built-in fetch of Electron's Node 24 cannot drive an undici@8
    // Agent; it must not be the one called with it.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('global fetch got an undici@8 dispatcher'))),
    );
    const dispatcher = await createPinnedDispatcher({
      url: new URL(`http://127.0.0.1:${port}`),
      addresses: [{ address: '127.0.0.1', family: 4 }],
    });
    try {
      await expect(
        openAiCompatibleChat(
          `http://127.0.0.1:${port}`,
          'k',
          'm',
          [{ role: 'user', content: 'hi' }],
          dispatcher,
        ),
      ).resolves.toBe('ok');
    } finally {
      await dispatcher.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('ai-providers imports fetch from undici next to its Dispatcher', () => {
    const src = readFileSync(new URL('./ai-providers.ts', import.meta.url), 'utf8');
    // #16: loaded on demand — still undici's own fetch, never the global one.
    expect(src).toMatch(/\{\s*fetch:\s*undiciFetch\s*\}\s*=\s*await import\('undici'\)/);
    expect(src).toMatch(/undiciFetch\(url, \{ \.\.\.init, dispatcher \}\)/);
  });
});

describe('time limits (#110)', () => {
  it('a chat may take up to AI_CHAT_TIMEOUT_MS, a key test up to AI_TEST_TIMEOUT_MS', async () => {
    expect(AI_CHAT_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
    expect(AI_TEST_TIMEOUT_MS).toBeLessThan(AI_CHAT_TIMEOUT_MS);
    const timeouts = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn(() =>
      Promise.resolve(okJson({ choices: [{ message: { content: 'x' } }] })),
    );
    vi.stubGlobal('fetch', fetchMock);

    await openAiCompatibleChat('https://api.example.com/v1', 'k', 'm', []);
    expect(timeouts).toHaveBeenLastCalledWith(AI_CHAT_TIMEOUT_MS);
    await testOpenAiCompatible('https://api.example.com/v1', 'k', 'm');
    expect(timeouts).toHaveBeenLastCalledWith(AI_TEST_TIMEOUT_MS);
  });

  it('an Anthropic call refuses redirects and has a time limit', async () => {
    const timeouts = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(okJson({ content: [{ type: 'text', text: 'hi' }] })),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(anthropicProviderChat('k', 'm', [])).resolves.toBe('hi');
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(timeouts).toHaveBeenLastCalledWith(AI_CHAT_TIMEOUT_MS);

    await testAnthropicProvider('k', 'm');
    expect(timeouts).toHaveBeenLastCalledWith(AI_TEST_TIMEOUT_MS);
  });
});

// Review 2026-11-12 #178: a success body was buffered whole, without a cap.
describe('a provider answer is read only up to AI_MAX_RESPONSE_BYTES (#178)', () => {
  function endlessAnswer(): {
    response: Response;
    pulls: () => number;
    cancelled: () => boolean;
  } {
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    return {
      response: new Response(stream, { status: 200 }),
      pulls: () => pulls,
      cancelled: () => cancelled,
    };
  }

  const maxPulls = AI_MAX_RESPONSE_BYTES / (64 * 1024) + 3;

  it('openAiCompatibleChat rejects an endless answer and cancels it', async () => {
    const answer = endlessAnswer();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(answer.response)),
    );
    await expect(openAiCompatibleChat('https://api.example.com/v1', 'k', 'm', [])).rejects.toThrow(
      /too large/i,
    );
    expect(answer.pulls()).toBeLessThan(maxPulls);
    expect(answer.cancelled()).toBe(true);
  });

  it('anthropicProviderChat rejects an endless answer and cancels it', async () => {
    const answer = endlessAnswer();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(answer.response)),
    );
    await expect(anthropicProviderChat('k', 'm', [])).rejects.toThrow(/too large/i);
    expect(answer.pulls()).toBeLessThan(maxPulls);
    expect(answer.cancelled()).toBe(true);
  });

  it('a normal answer still comes through', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(okJson({ choices: [{ message: { content: 'hallo' } }] }))),
    );
    await expect(openAiCompatibleChat('https://api.example.com/v1', 'k', 'm', [])).resolves.toBe(
      'hallo',
    );
  });
});

// Review 2026-11-12 #118: the system prompt described an older app — job
// types the "Neuer Job" form does not have, the removed VSS, two languages
// and no "Ordner & Zugriff" — so the assistant sent users the wrong way.
describe('the system prompt matches the current app (#118)', () => {
  const de = JSON.parse(
    readFileSync(
      new URL('../../../app/src/renderer/i18n/locales/de.json', import.meta.url),
      'utf8',
    ),
  ) as {
    simpleJob: Record<string, unknown>;
    jobs: { newJob: string };
    settings: { paths: { tab: string } };
  };

  it('names the four modes of the job form exactly as the form does', () => {
    for (const key of ['modeCopy', 'modeMirror', 'modeTwoWay', 'modeBackup']) {
      const label = de.simpleJob[key];
      expect(typeof label).toBe('string');
      expect(SYNCVAULT_SYSTEM_PROMPT).toContain(String(label));
    }
  });

  it('points to the job form and the folder-access tab', () => {
    expect(SYNCVAULT_SYSTEM_PROMPT).toContain(de.jobs.newJob);
    expect(SYNCVAULT_SYSTEM_PROMPT).toContain(de.settings.paths.tab);
    expect(SYNCVAULT_SYSTEM_PROMPT).toMatch(/UNC/);
  });

  it('claims no removed feature and no outdated language list', () => {
    expect(SYNCVAULT_SYSTEM_PROMPT).not.toMatch(/VSS|Shadow Copy/i);
    expect(SYNCVAULT_SYSTEM_PROMPT).not.toMatch(/Einweg-Sync/);
    expect(SYNCVAULT_SYSTEM_PROMPT).not.toMatch(/\(DE\/EN\)/);
    expect(SYNCVAULT_SYSTEM_PROMPT).not.toMatch(/German or English/);
  });
});
