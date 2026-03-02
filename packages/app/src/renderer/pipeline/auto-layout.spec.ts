import { describe, it, expect } from 'vitest';
import type { Node, Edge } from '@xyflow/react';
import { computeLayout } from './auto-layout.js';

describe('computeLayout', () => {
  it('returns repositioned nodes for a simple chain', () => {
    const nodes: Node[] = [
      { id: 'a', position: { x: 0, y: 0 }, data: {} },
      { id: 'b', position: { x: 0, y: 0 }, data: {} },
    ];
    const edges: Edge[] = [{ id: 'e1', source: 'a', target: 'b' }];
    const result = computeLayout(nodes, edges);
    expect(result).toHaveLength(2);
    const posA = result.find((n) => n.id === 'a')!.position;
    const posB = result.find((n) => n.id === 'b')!.position;
    expect(posA.x).toBeLessThan(posB.x);
  });

  it('preserves node data', () => {
    const nodes: Node[] = [{ id: 'a', position: { x: 0, y: 0 }, data: { label: 'test' } }];
    const result = computeLayout(nodes, []);
    expect(result[0]!.data).toEqual({ label: 'test' });
  });

  it('handles empty input', () => {
    expect(computeLayout([], [])).toEqual([]);
  });
});
