// ---------------------------------------------------------------------------
// SyncVault — starting the embedded server, all or nothing
// ---------------------------------------------------------------------------
// Review 2026-11-12 #87: a failed `listen` left a half-initialised server
// behind (open DB, engine never started). The quit drain then ran its
// SystemShutdown jobs from an app that had told the user its backend was down.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { startEmbedded, type EmbeddedServerLike } from './embedded-start.js';
import { createShutdownDrain } from './shutdown-drain.js';

function fakeServer(
  over: { listen?: Error; close?: Error | 'hang'; start?: Error; token?: undefined } = {},
) {
  const order: string[] = [];
  const server = {
    listen: vi.fn(async () => {
      order.push('listen');
      if (over.listen) throw over.listen;
    }),
    close: vi.fn(async (): Promise<void> => {
      order.push('close');
      if (over.close === 'hang') await new Promise(() => undefined);
      else if (over.close) throw over.close;
    }),
    repos: { settings: { get: vi.fn(() => ('token' in over ? undefined : 'tok')) } },
    syncEngine: {
      start: vi.fn(() => {
        order.push('start');
        if (over.start) throw over.start;
      }),
      stop: vi.fn(() => {
        order.push('stop');
      }),
      runShutdownJobsWithDeadline: vi.fn(async () => undefined),
    },
  };
  return { server, order };
}

const LISTEN = { port: 7432, host: '127.0.0.1' };

describe('startEmbedded', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // Review 2026-11-12 #73: system start fires once per process.
  it('passes fireSystemStart through to the engine', async () => {
    const { server } = fakeServer();
    await startEmbedded({
      createServer: async () => server,
      listen: LISTEN,
      onToken: vi.fn(),
      fireSystemStart: false,
    });
    expect(server.syncEngine.start).toHaveBeenCalledWith({ fireSystemStart: false });
  });

  // Review 2026-11-12 #41: the token is published only for a server that
  // really runs — a discarded one must not leave it behind.
  it('returns the server after listen → engine start → token', async () => {
    const { server, order } = fakeServer();
    const onToken = vi.fn(() => order.push('token'));
    const started = await startEmbedded({
      createServer: async () => server,
      listen: LISTEN,
      onToken,
    });
    expect(started).toBe(server);
    expect(server.listen).toHaveBeenCalledWith(LISTEN);
    expect(onToken).toHaveBeenCalledWith('tok');
    expect(order).toEqual(['listen', 'start', 'token']);
    expect(server.close).not.toHaveBeenCalled();
  });

  it('closes the server when the port is taken, and throws that same error', async () => {
    const taken = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    const { server } = fakeServer({ listen: taken });
    const onToken = vi.fn();
    await expect(
      startEmbedded({ createServer: async () => server, listen: LISTEN, onToken }),
    ).rejects.toBe(taken);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(server.syncEngine.start).not.toHaveBeenCalled();
    expect(onToken).not.toHaveBeenCalled();
  });

  it('closes the server when it produced no auth token', async () => {
    const { server } = fakeServer({ token: undefined });
    const onToken = vi.fn();
    await expect(
      startEmbedded({ createServer: async () => server, listen: LISTEN, onToken }),
    ).rejects.toThrow(/auth token/);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(onToken).not.toHaveBeenCalled();
  });

  it('stops the engine and closes the server when the engine start throws', async () => {
    const boom = new Error('engine');
    const { server, order } = fakeServer({ start: boom });
    const onToken = vi.fn();
    await expect(
      startEmbedded({ createServer: async () => server, listen: LISTEN, onToken }),
    ).rejects.toBe(boom);
    expect(order.slice(-2)).toEqual(['stop', 'close']);
    expect(onToken).not.toHaveBeenCalled();
  });

  it('still throws the original error when close fails', async () => {
    const taken = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    const { server } = fakeServer({ listen: taken, close: new Error('close failed') });
    await expect(
      startEmbedded({ createServer: async () => server, listen: LISTEN, onToken: vi.fn() }),
    ).rejects.toBe(taken);
  });

  it('does not wait forever for a close that never finishes', async () => {
    const taken = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    const { server } = fakeServer({ listen: taken, close: 'hang' });
    const settled = vi.fn();
    void startEmbedded({
      createServer: async () => server,
      listen: LISTEN,
      onToken: vi.fn(),
      closeTimeoutMs: 2_000,
    }).catch(settled);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(taken);
  });

  it('reports each phase, and which one failed', async () => {
    const taken = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    const { server } = fakeServer({ listen: taken });
    const trace = { begin: vi.fn(), ok: vi.fn(), fail: vi.fn() };
    await expect(
      startEmbedded({ createServer: async () => server, listen: LISTEN, onToken: vi.fn(), trace }),
    ).rejects.toBe(taken);
    expect(trace.begin.mock.calls.map((c) => c[0])).toEqual(['createServer', 'listen']);
    expect(trace.ok).toHaveBeenCalledWith('createServer');
    expect(trace.fail).toHaveBeenCalledWith('listen', 'EADDRINUSE');
  });

  it('a failed start leaves the quit drain nothing to run', async () => {
    const taken = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
    const { server } = fakeServer({ listen: taken });
    let holder: EmbeddedServerLike | null = null;
    try {
      holder = await startEmbedded({
        createServer: async () => server,
        listen: LISTEN,
        onToken: vi.fn(),
      });
    } catch {
      /* the failed start under test */
    }
    expect(holder).toBeNull();
    await createShutdownDrain({ teardown: () => undefined, getServer: () => null })();
    expect(server.syncEngine.runShutdownJobsWithDeadline).not.toHaveBeenCalled();
  });
});

// Review 2026-11-12 #73: electron-main fires system start once per process —
// the start after a config restore (or its rollback) passes false.
describe('electron-main system start once per process', () => {
  it('passes !systemStartFired and sets it after the first successful start', () => {
    const main = readFileSync(path.join(__dirname, 'electron-main.ts'), 'utf8');
    expect(main).toMatch(/fireSystemStart: !systemStartFired/);
    const afterStart = main.slice(main.indexOf('embeddedServer = await startEmbedded'));
    const set = afterStart.indexOf('systemStartFired = true');
    expect(set).toBeGreaterThan(-1);
    expect(set).toBeLessThan(afterStart.indexOf('} catch (err) {'));
  });
});
