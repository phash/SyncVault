import Dagre from '@dagrejs/dagre';
import type { Node, Edge } from '@xyflow/react';

const NODE_WIDTH = 220;
const NODE_HEIGHT = 80;

export function computeLayout(nodes: Node[], edges: Edge[]): Node[] {
  if (nodes.length === 0) return [];

  const g = new Dagre.graphlib.Graph().setDefaultEdgeLabel(() => ({}));
  g.setGraph({ rankdir: 'LR', nodesep: 80, ranksep: 280, marginx: 40, marginy: 40 });

  for (const node of nodes) {
    g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  for (const edge of edges) {
    g.setEdge(edge.source, edge.target);
  }

  // @dagrejs/dagre 3 types the chained graph builder as Graph<any,any,any>,
  // but Dagre.layout expects the default-labelled Graph. The runtime graph is
  // exactly that — assert the concrete parameter type the API declares.
  Dagre.layout(g as Parameters<typeof Dagre.layout>[0]);

  return nodes.map((node) => {
    const pos = g.node(node.id) as { x?: number; y?: number } | undefined;
    return {
      ...node,
      position: {
        x: (pos?.x ?? 0) - NODE_WIDTH / 2,
        y: (pos?.y ?? 0) - NODE_HEIGHT / 2,
      },
    };
  });
}
