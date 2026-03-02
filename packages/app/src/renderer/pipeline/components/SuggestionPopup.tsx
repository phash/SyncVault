// ---------------------------------------------------------------------------
// SyncVault — Suggestion Popup
// ---------------------------------------------------------------------------
// Floating menu that appears when "+" is clicked or a connection is dropped
// on empty space. Shows valid next nodes grouped by category.
// When a specific fromNodeType is provided, nodes are scored by relevance
// and split into "Empfohlen" (top 4) and "Weitere" (rest, collapsed).
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { NodeCategory, NodeDefinition } from '../types.js';
import { getValidSuccessors, getNodesByCategory, getRelevanceScore } from '../node-registry.js';
import { NodeIcon } from './PipelineNode.js';
import { usePipelineSettings } from '../../hooks/usePipelineSettings.js';
import { useNodeFrequency } from '../../hooks/useNodeFrequency.js';

export interface SuggestionPopupProps {
  /** Category of the node from which the user wants to add a successor. */
  fromCategory: NodeCategory | null;
  /** Specific node type of the predecessor (for relevance ranking). */
  fromNodeType?: string;
  /** Screen position where the popup should appear. */
  position: { x: number; y: number };
  /** Callback when a node type is selected. */
  onSelect: (definition: NodeDefinition) => void;
  /** Callback to close the popup. */
  onClose: () => void;
}

const CATEGORY_ORDER: NodeCategory[] = ['source', 'action', 'destination'];

/** Sub-group display order for action nodes. */
const ACTION_GROUP_ORDER = ['fileOps', 'transforms', 'flow', 'notifications'] as const;
const ACTION_GROUP_LABELS: Record<string, string> = {
  fileOps: 'pipeline.group.fileOps',
  transforms: 'pipeline.group.transforms',
  flow: 'pipeline.group.flow',
  notifications: 'pipeline.group.notifications',
};

/** How many items appear in the "Recommended" section. */
const RECOMMENDED_COUNT = 4;

export function SuggestionPopup({
  fromCategory,
  fromNodeType,
  position,
  onSelect,
  onClose,
}: SuggestionPopupProps): React.JSX.Element {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);

  // Drag state
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [collapsed, setCollapsed] = useState<Set<NodeCategory>>(new Set());
  const [moreCollapsed, setMoreCollapsed] = useState(true);
  const dragging = useRef(false);
  const dragStart = useRef({ x: 0, y: 0 });

  const { showAdvancedActions } = usePipelineSettings();
  const { getBonus } = useNodeFrequency();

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
    const firstBtn = ref.current?.querySelector<HTMLElement>(
      'button:not(.sv-suggestion-popup__drag-handle)',
    );
    firstBtn?.focus();
  }, []);

  // Drag logic
  const handleDragStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      dragging.current = true;
      dragStart.current = { x: e.clientX - dragOffset.x, y: e.clientY - dragOffset.y };

      const move = (ev: MouseEvent): void => {
        if (!dragging.current) return;
        setDragOffset({ x: ev.clientX - dragStart.current.x, y: ev.clientY - dragStart.current.y });
      };
      const up = (): void => {
        dragging.current = false;
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    },
    [dragOffset],
  );

  const toggleCollapsed = useCallback((cat: NodeCategory) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  }, []);

  // Get available nodes based on fromCategory
  let availableNodes = fromCategory
    ? getValidSuccessors(fromCategory)
    : [...getNodesByCategory('source')];

  // Filter advanced nodes when setting is off
  if (!showAdvancedActions) {
    availableNodes = availableNodes.filter((n) => !n.advanced);
  }

  // Score and sort when we have a specific fromNodeType
  const scored = availableNodes.map((node) => {
    const relevance = fromNodeType ? getRelevanceScore(fromNodeType, node.type) : 0.5;
    const freqBonus = fromNodeType ? getBonus(fromNodeType, node.type) : 0;
    return { node, score: relevance + freqBonus };
  });
  scored.sort((a, b) => b.score - a.score);

  // Split into recommended (top 4) and rest
  const hasFromNode = !!fromNodeType;
  const recommended = hasFromNode ? scored.slice(0, RECOMMENDED_COUNT) : [];
  const more = hasFromNode ? scored.slice(RECOMMENDED_COUNT) : scored;

  // Grouped view (only used when !hasFromNode)
  const grouped = CATEGORY_ORDER.map((cat) => ({
    category: cat,
    nodes: availableNodes.filter((n) => n.category === cat),
  })).filter((g) => g.nodes.length > 0);

  return (
    <div
      ref={ref}
      className="sv-suggestion-popup"
      style={{ left: position.x + dragOffset.x, top: position.y + dragOffset.y }}
      role="menu"
      aria-label={t('pipeline.addNode')}
    >
      {/* Drag handle */}
      <div
        className="sv-suggestion-popup__drag-handle"
        onMouseDown={handleDragStart}
        aria-hidden="true"
        title={t('pipeline.addNode')}
      >
        <span className="sv-suggestion-popup__drag-dots" aria-hidden="true">
          ⠿
        </span>
        <span>{t('pipeline.addNode')}</span>
      </div>

      {/* Scrollable content */}
      <div className="sv-suggestion-popup__body">
        {hasFromNode ? (
          <>
            {/* Recommended section */}
            {recommended.length > 0 && (
              <div className="sv-suggestion-popup__section">
                <div className="sv-suggestion-popup__section-label">
                  {t('pipeline.recommended')}
                </div>
                {recommended.map(({ node: nodeDef }) => (
                  <button
                    key={nodeDef.type}
                    type="button"
                    className={`sv-suggestion-popup__item sv-suggestion-popup__item--${nodeDef.category}`}
                    role="menuitem"
                    onClick={() => onSelect(nodeDef)}
                  >
                    <span className="sv-suggestion-popup__item-icon" aria-hidden="true">
                      <NodeIcon name={nodeDef.icon} />
                    </span>
                    <span className="sv-suggestion-popup__item-text">
                      <span className="sv-suggestion-popup__item-label">{t(nodeDef.labelKey)}</span>
                      <span className="sv-suggestion-popup__item-desc">
                        {t(nodeDef.descriptionKey)}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}
            {/* More section */}
            {more.length > 0 && (
              <div className="sv-suggestion-popup__section">
                <button
                  type="button"
                  className="sv-suggestion-popup__category sv-suggestion-popup__category--toggle"
                  onClick={() => setMoreCollapsed((prev) => !prev)}
                  aria-expanded={!moreCollapsed}
                >
                  <span aria-hidden="true">{moreCollapsed ? '▶' : '▼'}</span>
                  {t('pipeline.moreNodes')}
                </button>
                {!moreCollapsed &&
                  more.map(({ node: nodeDef }) => (
                    <button
                      key={nodeDef.type}
                      type="button"
                      className={`sv-suggestion-popup__item sv-suggestion-popup__item--${nodeDef.category}`}
                      role="menuitem"
                      onClick={() => onSelect(nodeDef)}
                    >
                      <span className="sv-suggestion-popup__item-icon" aria-hidden="true">
                        <NodeIcon name={nodeDef.icon} />
                      </span>
                      <span className="sv-suggestion-popup__item-text">
                        <span className="sv-suggestion-popup__item-label">
                          {t(nodeDef.labelKey)}
                        </span>
                        <span className="sv-suggestion-popup__item-desc">
                          {t(nodeDef.descriptionKey)}
                        </span>
                      </span>
                    </button>
                  ))}
              </div>
            )}
          </>
        ) : (
          /* Original grouped view for empty canvas (no fromNodeType) */
          <>
            {grouped.map((group) => {
              const isAction = group.category === 'action';
              const isCollapsed = collapsed.has(group.category);

              // Sub-group actions by their group field
              const subGroups = isAction
                ? ACTION_GROUP_ORDER.map((g) => ({
                    key: g,
                    label: ACTION_GROUP_LABELS[g] ?? g,
                    nodes: group.nodes.filter((n) => n.group === g),
                  })).filter((sg) => sg.nodes.length > 0)
                : null;

              return (
                <div key={group.category} className="sv-suggestion-popup__group">
                  <button
                    type="button"
                    className="sv-suggestion-popup__category sv-suggestion-popup__category--toggle"
                    onClick={() => toggleCollapsed(group.category)}
                    aria-expanded={!isCollapsed}
                  >
                    <span aria-hidden="true">{isCollapsed ? '▶' : '▼'}</span>
                    {t(`pipeline.category.${group.category}`)}
                  </button>
                  {!isCollapsed && subGroups
                    ? subGroups.map((sg) => (
                        <div key={sg.key} className="sv-suggestion-popup__subgroup">
                          <div className="sv-suggestion-popup__subgroup-label">{t(sg.label)}</div>
                          {sg.nodes.map((nodeDef) => (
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
                                <span className="sv-suggestion-popup__item-label">
                                  {t(nodeDef.labelKey)}
                                </span>
                                <span className="sv-suggestion-popup__item-desc">
                                  {t(nodeDef.descriptionKey)}
                                </span>
                              </span>
                            </button>
                          ))}
                        </div>
                      ))
                    : !isCollapsed &&
                      group.nodes.map((nodeDef) => (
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
                            <span className="sv-suggestion-popup__item-label">
                              {t(nodeDef.labelKey)}
                            </span>
                            <span className="sv-suggestion-popup__item-desc">
                              {t(nodeDef.descriptionKey)}
                            </span>
                          </span>
                        </button>
                      ))}
                </div>
              );
            })}
          </>
        )}
        {availableNodes.length === 0 && (
          <div className="sv-suggestion-popup__empty">{t('pipeline.noValidNodes')}</div>
        )}
      </div>
    </div>
  );
}
