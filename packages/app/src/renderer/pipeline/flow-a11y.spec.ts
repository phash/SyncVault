// ---------------------------------------------------------------------------
// SyncVault — React Flow screen-reader texts (review 2026-11-12 (2) #176)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import type { Edge, Node } from '@xyflow/react';
import i18n from '../i18n/index.js';
import { buildFlowAriaLabels, withEdgeAriaLabels } from './flow-a11y.js';

const t = i18n.getFixedT('de');

describe('buildFlowAriaLabels', () => {
  it('replaces every English node, edge and handle text', () => {
    const labels = buildFlowAriaLabels(t);
    for (const key of [
      'node.a11yDescription.default',
      'node.a11yDescription.keyboardDisabled',
      'edge.a11yDescription.default',
      'handle.ariaLabel',
    ] as const) {
      expect(labels[key]).toBeTruthy();
      expect(labels[key]).not.toMatch(/Press|Handle/);
    }
    expect(labels['node.a11yDescription.keyboardDisabled']).toMatch(/Eingabe/);
  });

  it.each([
    ['up', 'oben'],
    ['down', 'unten'],
    ['left', 'links'],
    ['right', 'rechts'],
  ])('announces a move %s in German', (direction, word) => {
    const message = buildFlowAriaLabels(t)['node.a11yDescription.ariaLiveMessage']?.({
      direction,
      x: 240,
      y: 120,
    });
    expect(message).toContain(word);
    expect(message).toContain('240');
    expect(message).not.toMatch(/Moved/);
  });
});

describe('withEdgeAriaLabels', () => {
  const nodes: Node[] = [
    { id: 'node-1', position: { x: 0, y: 0 }, data: { label: 'pipeline.nodes.localSource' } },
    { id: 'node-2', position: { x: 0, y: 0 }, data: { label: 'pipeline.nodes.localDest' } },
    { id: 'add-node-3', type: 'addNode', position: { x: 0, y: 0 }, data: {} },
  ];

  it('names both steps of an edge, never their ids', () => {
    const [edge] = withEdgeAriaLabels([{ id: 'e1', source: 'node-1', target: 'node-2' }], nodes, t);
    expect(edge?.ariaLabel).toContain(t('pipeline.nodes.localSource'));
    expect(edge?.ariaLabel).toContain(t('pipeline.nodes.localDest'));
    expect(edge?.ariaLabel).not.toMatch(/node-|Edge from/);
  });

  it('names the + node by what it does', () => {
    const [edge] = withEdgeAriaLabels(
      [{ id: 'e2', source: 'node-2', target: 'add-node-3' }],
      nodes,
      t,
    );
    expect(edge?.ariaLabel).toContain(t('pipeline.addNode'));
  });

  it('keeps the same array when nothing changes the labels', () => {
    const edges: Edge[] = [{ id: 'e1', source: 'node-1', target: 'node-2' }];
    const once = withEdgeAriaLabels(edges, nodes, t);
    expect(withEdgeAriaLabels(once, nodes, t)).toBe(once);
  });
});
