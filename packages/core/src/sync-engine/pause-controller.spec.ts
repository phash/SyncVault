import { describe, it, expect } from 'vitest';
import { PauseController } from './pause-controller.js';

describe('PauseController', () => {
  it('should not be paused initially', () => {
    const pc = new PauseController();
    expect(pc.isPaused).toBe(false);
  });

  it('should be paused after pause()', () => {
    const pc = new PauseController();
    pc.pause();
    expect(pc.isPaused).toBe(true);
  });

  it('should not be paused after resume()', () => {
    const pc = new PauseController();
    pc.pause();
    pc.resume();
    expect(pc.isPaused).toBe(false);
  });

  it('should handle multiple pause/resume cycles', () => {
    const pc = new PauseController();
    pc.pause();
    expect(pc.isPaused).toBe(true);
    pc.resume();
    expect(pc.isPaused).toBe(false);
    pc.pause();
    expect(pc.isPaused).toBe(true);
  });
});
