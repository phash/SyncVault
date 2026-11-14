// ---------------------------------------------------------------------------
// SyncVault — React Flow screen-reader texts
// ---------------------------------------------------------------------------
// Review 2026-11-12 (2) #176: React Flow announces its nodes, edges and
// moves in English ("Press enter or space to select a node", "Edge from
// node-1731… to node-1731…"). These replace them with the UI language and
// name an edge by the two steps it connects.
// ---------------------------------------------------------------------------

import type { AriaLabelConfig, Edge, Node } from '@xyflow/react';
import type { TFunction } from 'i18next';

const DIRECTIONS = new Set(['up', 'down', 'left', 'right']);

/** React Flow's `ariaLabelConfig` in the UI language. */
export function buildFlowAriaLabels(t: TFunction): Partial<AriaLabelConfig> {
  return {
    'node.a11yDescription.default': t('pipeline.a11y.nodeDescription'),
    'node.a11yDescription.keyboardDisabled': t('pipeline.a11y.nodeDescriptionMovable'),
    'node.a11yDescription.ariaLiveMessage': ({ direction, x, y }) =>
      t('pipeline.a11y.nodeMoved', {
        direction: DIRECTIONS.has(direction)
          ? t(`pipeline.a11y.direction.${direction}`)
          : direction,
        x,
        y,
      }),
    'edge.a11yDescription.default': t('pipeline.a11y.edgeDescription'),
    'handle.ariaLabel': t('pipeline.a11y.handle'),
  };
}

/** The name a step has on the canvas: its node label, or "add a step". */
function stepName(node: Node | undefined, t: TFunction): string {
  if (!node) return '?';
  if (node.type === 'addNode') return t('pipeline.addNode');
  const label = node.data['label'];
  return typeof label === 'string' ? t(label) : '?';
}

/**
 * `edges` with an `ariaLabel` naming both steps. Returns `edges` itself when
 * every label is already right, so React Flow gets no new array per render.
 */
export function withEdgeAriaLabels(edges: Edge[], nodes: Node[], t: TFunction): Edge[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  let changed = false;
  const labelled = edges.map((e) => {
    const ariaLabel = t('pipeline.a11y.edgeLabel', {
      from: stepName(byId.get(e.source), t),
      to: stepName(byId.get(e.target), t),
    });
    if (e.ariaLabel === ariaLabel) return e;
    changed = true;
    return { ...e, ariaLabel };
  });
  return changed ? labelled : edges;
}

/**
 * {@link withEdgeAriaLabels} for an editor that keeps its edges unlabelled
 * and whose nodes array changes on every drag frame. Remembers, per edge
 * object, the label and labelled copy it made, and gives the previous
 * result array back while every edge is the same — so React Flow does not
 * rebuild and re-render every edge per frame.
 */
export function createEdgeLabeller(): (edges: Edge[], nodes: Node[], t: TFunction) => Edge[] {
  const made = new WeakMap<Edge, { ariaLabel: string; edge: Edge }>();
  let previous: Edge[] = [];
  return (edges, nodes, t) => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const next = edges.map((e) => {
      const ariaLabel = t('pipeline.a11y.edgeLabel', {
        from: stepName(byId.get(e.source), t),
        to: stepName(byId.get(e.target), t),
      });
      if (e.ariaLabel === ariaLabel) return e;
      const hit = made.get(e);
      if (hit !== undefined && hit.ariaLabel === ariaLabel) return hit.edge;
      const edge = { ...e, ariaLabel };
      made.set(e, { ariaLabel, edge });
      return edge;
    });
    const same = next.length === previous.length && next.every((e, i) => e === previous[i]);
    if (!same) previous = next;
    return previous;
  };
}
