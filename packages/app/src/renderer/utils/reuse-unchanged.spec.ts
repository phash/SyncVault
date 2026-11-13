import { describe, it, expect } from 'vitest';
import { reuseUnchanged } from './reuse-unchanged.js';

// Review 2026-11-12 #99: a reload that brings the same data keeps the same
// objects, so memoised cards skip their render.
describe('reuseUnchanged', () => {
  const a = { id: 'a', name: 'A', updatedAt: 1 };
  const b = { id: 'b', name: 'B', updatedAt: 1 };

  it('returns the previous array when nothing changed', () => {
    const prev = [a, b];
    expect(reuseUnchanged(prev, [{ ...a }, { ...b }])).toBe(prev);
  });

  it('replaces only the item that changed', () => {
    const next = reuseUnchanged([a, b], [{ ...a }, { ...b, name: 'B2' }]);
    expect(next[0]).toBe(a);
    expect(next[1]).toEqual({ ...b, name: 'B2' });
  });

  it('a field change with the same updatedAt is still seen', () => {
    const next = reuseUnchanged([a], [{ ...a, name: 'other' }]);
    expect(next[0]?.name).toBe('other');
  });

  it('an added or removed item gives a new array', () => {
    const prev = [a, b];
    expect(reuseUnchanged(prev, [{ ...a }])).not.toBe(prev);
    expect(
      reuseUnchanged(prev, [{ ...a }, { ...b }, { id: 'c', name: 'C', updatedAt: 1 }]),
    ).toHaveLength(3);
  });

  it('a new order gives a new array with the same objects', () => {
    const prev = [a, b];
    const next = reuseUnchanged(prev, [{ ...b }, { ...a }]);
    expect(next).not.toBe(prev);
    expect(next[0]).toBe(b);
    expect(next[1]).toBe(a);
  });
});
