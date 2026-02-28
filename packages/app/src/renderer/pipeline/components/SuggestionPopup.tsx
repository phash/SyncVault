// ---------------------------------------------------------------------------
// SyncVault — Suggestion Popup
// ---------------------------------------------------------------------------
// Floating menu that appears when "+" is clicked or a connection is dropped
// on empty space. Shows valid next nodes grouped by category.
// ---------------------------------------------------------------------------

import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { NodeCategory, NodeDefinition } from '../types.js';
import { getValidSuccessors, getNodesByCategory } from '../node-registry.js';
import { NodeIcon } from './PipelineNode.js';

export interface SuggestionPopupProps {
  /** Category of the node from which the user wants to add a successor. */
  fromCategory: NodeCategory | null;
  /** Screen position where the popup should appear. */
  position: { x: number; y: number };
  /** Callback when a node type is selected. */
  onSelect: (definition: NodeDefinition) => void;
  /** Callback to close the popup. */
  onClose: () => void;
}

const CATEGORY_ORDER: NodeCategory[] = ['source', 'action', 'destination'];

export function SuggestionPopup({
  fromCategory,
  position,
  onSelect,
  onClose,
}: SuggestionPopupProps): React.JSX.Element {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);

  // Close on outside click
  useEffect(() => {
    const handleClick = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [onClose]);

  // Close on Escape
  useEffect(() => {
    const handleKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [onClose]);

  // Focus first button on mount
  useEffect(() => {
    const firstBtn = ref.current?.querySelector<HTMLElement>('button');
    firstBtn?.focus();
  }, []);

  // Get available nodes based on fromCategory
  const availableNodes = fromCategory
    ? getValidSuccessors(fromCategory)
    : [...getNodesByCategory('source')];

  // Group by category
  const grouped = CATEGORY_ORDER.map((cat) => ({
    category: cat,
    nodes: availableNodes.filter((n) => n.category === cat),
  })).filter((g) => g.nodes.length > 0);

  return (
    <div
      ref={ref}
      className="sv-suggestion-popup"
      style={{ left: position.x, top: position.y }}
      role="menu"
      aria-label={t('pipeline.addNode')}
    >
      <div className="sv-suggestion-popup__header">{t('pipeline.addNode')}</div>
      {grouped.map((group) => (
        <div key={group.category} className="sv-suggestion-popup__group">
          <div className="sv-suggestion-popup__category">
            {t(`pipeline.category.${group.category}`)}
          </div>
          {group.nodes.map((nodeDef) => (
            <button
              key={nodeDef.type}
              type="button"
              className={`sv-suggestion-popup__item sv-suggestion-popup__item--${group.category}`}
              role="menuitem"
              onClick={() => onSelect(nodeDef)}
            >
              <span className="sv-suggestion-popup__item-icon" aria-hidden="true">
                <NodeIcon name={nodeDef.icon} />
              </span>
              <span className="sv-suggestion-popup__item-text">
                <span className="sv-suggestion-popup__item-label">{t(nodeDef.labelKey)}</span>
                <span className="sv-suggestion-popup__item-desc">{t(nodeDef.descriptionKey)}</span>
              </span>
            </button>
          ))}
        </div>
      ))}
      {availableNodes.length === 0 && (
        <div className="sv-suggestion-popup__empty">{t('pipeline.noValidNodes')}</div>
      )}
    </div>
  );
}
