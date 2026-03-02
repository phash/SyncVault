// ---------------------------------------------------------------------------
// SyncVault — Node Sidebar (Drag & Drop)
// ---------------------------------------------------------------------------
// Lists all node types from NODE_REGISTRY grouped by category.
// Each item is draggable — drops onto the React Flow canvas.
// ---------------------------------------------------------------------------

import React from 'react';
import { useTranslation } from 'react-i18next';
import { getNodesByCategory } from '../node-registry.js';
import type { NodeCategory } from '../types.js';

const CATEGORIES: { key: NodeCategory; labelKey: string }[] = [
  { key: 'source', labelKey: 'pipelineSidebar.sources' },
  { key: 'action', labelKey: 'pipelineSidebar.actions' },
  { key: 'destination', labelKey: 'pipelineSidebar.destinations' },
];

export function NodeSidebar(): React.JSX.Element {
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
              <div
                key={node.type}
                className={`sv-node-sidebar__item sv-node-sidebar__item--${key}`}
                draggable
                onDragStart={(e) => onDragStart(e, node.type)}
                role="button"
                tabIndex={0}
                aria-label={t(node.labelKey)}
              >
                <span className="sv-node-sidebar__icon" aria-hidden="true">
                  {node.icon}
                </span>
                <span className="sv-node-sidebar__label">{t(node.labelKey)}</span>
              </div>
            ))}
          </div>
        );
      })}
    </aside>
  );
}
