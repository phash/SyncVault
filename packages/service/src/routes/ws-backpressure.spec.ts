// ---------------------------------------------------------------------------
// Review 2026-11-12 #201: a connected client that stopped reading (renderer
// hung, paused in DevTools) made the service queue every progress and log
// frame in memory for the life of the socket.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import type { Mock } from 'vitest';
import { deliverFrame, WS_HARD_BUFFER_CAP, WS_SOFT_BUFFER_CAP } from './ws-routes.js';

function fakeClient(bufferedAmount: number): {
  readyState: number;
  bufferedAmount: number;
  send: Mock<(data: string) => void>;
  close: Mock<(code: number, reason: string) => void>;
} {
  return {
    readyState: 1,
    bufferedAmount,
    send: vi.fn<(data: string) => void>(),
    close: vi.fn<(code: number, reason: string) => void>(),
  };
}

describe('deliverFrame (#201)', () => {
  it('sends every frame to a client that keeps up', () => {
    const c = fakeClient(0);
    expect(deliverFrame(c, 'step:log', 'x')).toBe('sent');
    expect(c.send).toHaveBeenCalledWith('x');
  });

  it('drops progress and log frames above the soft cap', () => {
    for (const type of ['job:progress', 'step:progress', 'step:log']) {
      const c = fakeClient(WS_SOFT_BUFFER_CAP + 1);
      expect(deliverFrame(c, type, 'x')).toBe('dropped');
      expect(c.send).not.toHaveBeenCalled();
    }
  });

  it('still sends terminal and state events above the soft cap', () => {
    for (const type of [
      'workflow:started',
      'workflow:finished',
      'job:finished',
      'service:status',
      'step:completed',
    ]) {
      const c = fakeClient(WS_SOFT_BUFFER_CAP + 1);
      expect(deliverFrame(c, type, 'x')).toBe('sent');
      expect(c.send).toHaveBeenCalledWith('x');
    }
  });

  it('closes a client above the hard cap with 1013', () => {
    const c = fakeClient(WS_HARD_BUFFER_CAP + 1);
    expect(deliverFrame(c, 'workflow:finished', 'x')).toBe('closed');
    expect(c.send).not.toHaveBeenCalled();
    expect(c.close).toHaveBeenCalledWith(1013, 'Slow consumer');
  });

  it('skips a socket that is not open', () => {
    const c = { ...fakeClient(0), readyState: 3 };
    expect(deliverFrame(c, 'step:log', 'x')).toBe('skipped');
    expect(c.send).not.toHaveBeenCalled();
  });
});
