// ---------------------------------------------------------------------------
// SyncVault — Node Sidebar (Drag & Drop)
// ---------------------------------------------------------------------------
// Lists all node types from NODE_REGISTRY grouped by category.
// Each item is a button: a click (or Enter / Space) adds the block, and it can
// still be dragged onto the React Flow canvas (review 2026-11-12 (3) #146).
// ---------------------------------------------------------------------------

import React from 'react';
import { useTranslation } from 'react-i18next';
import { getNodesByCategory } from '../node-registry.js';
import type { NodeCategory } from '../types.js';
import { NodeIcon } from './PipelineNode.js';

const CATEGORIES: { key: NodeCategory; labelKey: string }[] = [
  { key: 'source', labelKey: 'pipelineSidebar.sources' },
  { key: 'action', labelKey: 'pipelineSidebar.actions' },
  { key: 'destination', labelKey: 'pipelineSidebar.destinations' },
];

export interface NodeSidebarProps {
  /** Adds a block of this node type to the canvas. */
  onAddNode: (nodeType: string) => void;
}

export function NodeSidebar({ onAddNode }: NodeSidebarProps): React.JSX.Element {
  const { t } = useTranslation();

  const onDragStart = (event: React.DragEvent, nodeType: string): void => {
    event.dataTransfer.setData('application/syncvault-node-type', nodeType);
    event.dataTransfer.effectAllowed = 'move';
  };

  return (
    <aside className="sv-node-sidebar" aria-label={t('pipelineSidebar.title')}>
      <h3 className="sv-node-sidebar__title">{t('pipelineSidebar.title')}</h3>
      <p className="sv-node-sidebar__hint">{t('pipelineSidebar.dragHint')}</p>

      {CATEGORIES.map(({ key, labelKey }) => {
        const nodes = getNodesByCategory(key);
        if (nodes.length === 0) return null;
        return (
          <div key={key} className="sv-node-sidebar__group">
            <h4 className="sv-node-sidebar__group-title">{t(labelKey)}</h4>
            {nodes.map((node) => (
              <button
                type="button"
                key={node.type}
                className={`sv-node-sidebar__item sv-node-sidebar__item--${key}`}
                draggable
                onDragStart={(e) => onDragStart(e, node.type)}
                onClick={() => onAddNode(node.type)}
              >
                {/* Review 2026-11-12 (3) #75: the icon, never its name as text. */}
                <span className="sv-node-sidebar__icon" aria-hidden="true">
                  <NodeIcon name={node.icon} />
                </span>
                <span className="sv-node-sidebar__label">{t(node.labelKey)}</span>
              </button>
            ))}
          </div>
        );
      })}
    </aside>
  );
}
