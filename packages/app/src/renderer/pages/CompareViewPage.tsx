// ---------------------------------------------------------------------------
// SyncVault — Compare View Page (Redesigned)
// ---------------------------------------------------------------------------
// Split-panel source/destination file tree with colour-coded diff actions.
// Users can de-select individual files before starting a sync.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SyncPlan } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useServiceUnavailableMessage } from '../hooks/useServiceUnavailableMessage.js';
import { useNavigation } from '../context/NavigationContext.js';
import { ErrorState } from '../components/ui/ErrorState.js';
// UI-03: shared singleton byte formatter.
import { formatBytes } from '../utils/format.js';

// UI-07: cap the number of tree rows rendered at once. A real backup plan can
// list tens of thousands of files; rendering them all (plus rebuilding the
// flattened list on every expand) froze the UI for seconds. We window the
// flattened list with an incremental "show more" instead of pulling in a
// virtualization dependency, consistent with the UndoPage pagination approach.
const TREE_WINDOW_SIZE = 200;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A node in the virtual file tree rendered in each panel. */
export interface TreeNode {
  /** Full relative path (e.g. "docs/readme.md"). */
  path: string;
  /** Display label (last segment). */
  name: string;
  /** Whether this is a directory (has children). */
  isDirectory: boolean;
  /** Children for directories. */
  children: TreeNode[];
  /** Diff status derived from the SyncPlan. */
  status: FileStatus;
  /** Size in bytes (0 for directories). */
  size: number;
  /** Last modification timestamp (0 for directories). */
  mtime: number;
  /** Whether this node is expanded in the tree. */
  expanded: boolean;
  /** Depth level for indentation. */
  depth: number;
}

export type FileStatus = 'new' | 'modified' | 'deleted' | 'unchanged' | 'conflict';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** CSS class names for each file status (WCAG: not color alone). */
const STATUS_CLASSES: Record<FileStatus, string> = {
  new: 'sv-file-status--new',
  modified: 'sv-file-status--modified',
  deleted: 'sv-file-status--deleted',
  unchanged: 'sv-file-status--unchanged',
  conflict: 'sv-file-status--conflict',
};

/** Short label characters shown alongside status color. */
const STATUS_ICONS: Record<FileStatus, string> = {
  new: '+',
  modified: '~',
  deleted: '-',
  unchanged: ' ',
  conflict: '!',
};

/** Build a tree from a flat list of actions with their statuses. */
export function buildTree(
  entries: Array<{ path: string; status: FileStatus; size: number; mtime: number }>,
): TreeNode[] {
  const root: TreeNode[] = [];
  const dirMap = new Map<string, TreeNode>();

  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));

  for (const entry of sorted) {
    const segments = entry.path.split('/');
    let parentChildren = root;
    let currentPath = '';

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!;
      currentPath = currentPath ? `${currentPath}/${segment}` : segment;
      const isLast = i === segments.length - 1;

      if (isLast) {
        parentChildren.push({
          path: entry.path,
          name: segment,
          isDirectory: false,
          children: [],
          status: entry.status,
          size: entry.size,
          mtime: entry.mtime,
          expanded: false,
          depth: i,
        });
      } else {
        let dirNode = dirMap.get(currentPath);
        if (!dirNode) {
          dirNode = {
            path: currentPath,
            name: segment,
            isDirectory: true,
            children: [],
            status: 'unchanged',
            size: 0,
            mtime: 0,
            expanded: true,
            depth: i,
          };
          dirMap.set(currentPath, dirNode);
          parentChildren.push(dirNode);
        }
        parentChildren = dirNode.children;
      }
    }
  }

  return root;
}

/** Flatten a tree into a list of visible nodes (respecting expanded state). */
export function flattenTree(nodes: TreeNode[]): TreeNode[] {
  const result: TreeNode[] = [];
  function walk(items: TreeNode[]): void {
    for (const node of items) {
      result.push(node);
      if (node.isDirectory && node.expanded) {
        walk(node.children);
      }
    }
  }
  walk(nodes);
  return result;
}

/** Derive source and destination entries from a SyncPlan. */
export function planToEntries(plan: SyncPlan): {
  sourceEntries: Array<{ path: string; status: FileStatus; size: number; mtime: number }>;
  destEntries: Array<{ path: string; status: FileStatus; size: number; mtime: number }>;
} {
  const sourceEntries: Array<{ path: string; status: FileStatus; size: number; mtime: number }> =
    [];
  const destEntries: Array<{ path: string; status: FileStatus; size: number; mtime: number }> = [];

  for (const action of plan.toCopy) {
    const path = action.sourcePath ?? action.destPath ?? action.fileInfo.relativePath;
    sourceEntries.push({
      path,
      status: 'new',
      size: action.fileInfo.size,
      mtime: action.fileInfo.mtime,
    });
    destEntries.push({
      path,
      status: 'modified',
      size: action.fileInfo.size,
      mtime: action.fileInfo.mtime,
    });
  }

  for (const action of plan.toDelete) {
    const path = action.destPath ?? action.fileInfo.relativePath;
    destEntries.push({
      path,
      status: 'deleted',
      size: action.fileInfo.size,
      mtime: action.fileInfo.mtime,
    });
  }

  for (const action of plan.toSkip) {
    const path = action.sourcePath ?? action.fileInfo.relativePath;
    sourceEntries.push({
      path,
      status: 'unchanged',
      size: action.fileInfo.size,
      mtime: action.fileInfo.mtime,
    });
    destEntries.push({
      path,
      status: 'unchanged',
      size: action.fileInfo.size,
      mtime: action.fileInfo.mtime,
    });
  }

  for (const action of plan.conflicts) {
    const path = action.sourcePath ?? action.fileInfo.relativePath;
    sourceEntries.push({
      path,
      status: 'conflict',
      size: action.fileInfo.size,
      mtime: action.fileInfo.mtime,
    });
    destEntries.push({
      path,
      status: 'conflict',
      size: action.conflictInfo?.destInfo.size ?? action.fileInfo.size,
      mtime: action.conflictInfo?.destInfo.mtime ?? action.fileInfo.mtime,
    });
  }

  return { sourceEntries, destEntries };
}

// ---------------------------------------------------------------------------
// FileTreePanel sub-component
// ---------------------------------------------------------------------------

interface FileTreePanelProps {
  label: string;
  tree: TreeNode[];
  excluded: Set<string>;
  onToggleExclude: (path: string) => void;
  onToggleExpand: (path: string) => void;
}

function FileTreePanel({
  label,
  tree,
  excluded,
  onToggleExclude,
  onToggleExpand,
}: FileTreePanelProps): React.JSX.Element {
  const { t } = useTranslation();
  const flatNodes = useMemo(() => flattenTree(tree), [tree]);
  const [focusedIndex, setFocusedIndex] = useState(-1);
  // UI-07: window the flattened list — render at most `visibleCount` rows.
  const [visibleCount, setVisibleCount] = useState(TREE_WINDOW_SIZE);
  const treeRef = useRef<HTMLUListElement>(null);

  const visibleNodes = useMemo(() => flatNodes.slice(0, visibleCount), [flatNodes, visibleCount]);
  const hasMore = flatNodes.length > visibleNodes.length;

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      let nextIndex = focusedIndex;

      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          nextIndex = Math.min(focusedIndex + 1, visibleNodes.length - 1);
          break;
        case 'ArrowUp':
          e.preventDefault();
          nextIndex = Math.max(focusedIndex - 1, 0);
          break;
        case 'ArrowRight': {
          e.preventDefault();
          const currentNode = visibleNodes[focusedIndex];
          if (currentNode?.isDirectory && !currentNode.expanded) {
            onToggleExpand(currentNode.path);
          }
          break;
        }
        case 'ArrowLeft': {
          e.preventDefault();
          const currentNode = visibleNodes[focusedIndex];
          if (currentNode?.isDirectory && currentNode.expanded) {
            onToggleExpand(currentNode.path);
          }
          break;
        }
        case ' ': {
          e.preventDefault();
          const currentNodeSpace = visibleNodes[focusedIndex];
          if (currentNodeSpace && !currentNodeSpace.isDirectory) {
            onToggleExclude(currentNodeSpace.path);
          }
          break;
        }
        case 'Home':
          e.preventDefault();
          nextIndex = 0;
          break;
        case 'End':
          e.preventDefault();
          nextIndex = visibleNodes.length - 1;
          break;
        default:
          return;
      }

      setFocusedIndex(nextIndex);
    },
    [visibleNodes, focusedIndex, onToggleExclude, onToggleExpand],
  );

  return (
    <div className="sv-file-panel">
      <div className="sv-file-panel__header">{label}</div>
      <div className="sv-file-panel__body">
        <ul
          ref={treeRef}
          role="tree"
          aria-label={label}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            if (focusedIndex < 0 && flatNodes.length > 0) setFocusedIndex(0);
          }}
          style={{ listStyle: 'none', margin: 0, padding: 0 }}
        >
          {visibleNodes.map((node, index) => {
            const isExcluded = excluded.has(node.path);
            const isFocused = index === focusedIndex;
            const statusClass = STATUS_CLASSES[node.status];
            const statusIcon = STATUS_ICONS[node.status];

            return (
              <li
                key={node.path}
                role="treeitem"
                aria-expanded={node.isDirectory ? node.expanded : undefined}
                aria-selected={!node.isDirectory ? !isExcluded : true}
                aria-level={node.depth + 1}
                aria-label={`${node.name} ${t(`compareView.status.${node.status}`)}`}
                className={`sv-file-panel__item${isFocused ? ' sv-file-panel__item--focused' : ''}`}
                style={{ paddingLeft: `${12 + node.depth * 20}px` }}
                onClick={() => {
                  setFocusedIndex(index);
                  if (node.isDirectory) {
                    onToggleExpand(node.path);
                  } else {
                    onToggleExclude(node.path);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    if (node.isDirectory) {
                      onToggleExpand(node.path);
                    } else {
                      onToggleExclude(node.path);
                    }
                  }
                }}
                data-testid={`tree-item-${node.path}`}
              >
                {node.isDirectory ? (
                  <span className="sv-file-panel__expand-icon" aria-hidden="true">
                    {node.expanded ? '\u25BE' : '\u25B8'}
                  </span>
                ) : (
                  <input
                    type="checkbox"
                    checked={!isExcluded}
                    onChange={() => onToggleExclude(node.path)}
                    aria-label={t('compareView.includeFile', { name: node.name })}
                    tabIndex={-1}
                    onClick={(e) => e.stopPropagation()}
                  />
                )}
                <span className={`sv-file-panel__status-badge ${statusClass}`} aria-hidden="true">
                  {statusIcon}
                </span>
                <span
                  className={`sv-file-panel__name ${statusClass}${isExcluded ? ' sv-file-panel__name--excluded' : ''}`}
                >
                  {node.name}
                </span>
                {!node.isDirectory && (
                  <span className="sv-file-panel__size">{formatBytes(node.size)}</span>
                )}
              </li>
            );
          })}
          {flatNodes.length === 0 && (
            <li role="treeitem" aria-selected={false} className="sv-file-panel__empty">
              {t('compareView.noFiles')}
            </li>
          )}
          {/* UI-07: incremental reveal so a 10k-file plan doesn't render all
              rows up-front (which froze the UI). */}
          {hasMore && (
            <li role="treeitem" aria-selected={false} className="sv-file-panel__more">
              <button
                type="button"
                className="sv-btn sv-btn--ghost sv-btn--sm"
                onClick={() => setVisibleCount((c) => c + TREE_WINDOW_SIZE)}
                data-testid="tree-show-more"
              >
                {t('compareView.showMore', {
                  shown: visibleNodes.length,
                  total: flatNodes.length,
                })}
              </button>
            </li>
          )}
        </ul>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main Component
// ---------------------------------------------------------------------------

export function CompareViewPage(): React.JSX.Element {
  const { t } = useTranslation();
  // Review 2026-11-12 #99: the words for "not reachable" depend on the mode.
  const unavailableMessage = useServiceUnavailableMessage();
  const api = useServiceApi();
  const { params, navigate } = useNavigation();

  // -- State ----------------------------------------------------------------

  const [plan, setPlan] = useState<SyncPlan | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [sourceTree, setSourceTree] = useState<TreeNode[]>([]);
  const [destTree, setDestTree] = useState<TreeNode[]>([]);

  // -- Data fetching --------------------------------------------------------

  const loadPlan = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const jobId = params['jobId'] ?? '';
      const data = await api.fetchComparePlan(jobId);
      setPlan(data);

      const { sourceEntries, destEntries } = planToEntries(data);
      setSourceTree(buildTree(sourceEntries));
      setDestTree(buildTree(destEntries));
    } catch {
      setError(t('common.serviceUnavailable'));
    } finally {
      setLoading(false);
    }
  }, [api, params, t]);

  useEffect(() => {
    void loadPlan();
  }, [loadPlan]);

  // -- Handlers -------------------------------------------------------------

  const handleToggleExclude = useCallback((path: string) => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }, []);

  const handleToggleExpand = useCallback((path: string) => {
    const toggleInTree = (nodes: TreeNode[]): TreeNode[] =>
      nodes.map((node) => {
        if (node.path === path) {
          return { ...node, expanded: !node.expanded };
        }
        if (node.children.length > 0) {
          return { ...node, children: toggleInTree(node.children) };
        }
        return node;
      });

    setSourceTree((prev) => toggleInTree(prev));
    setDestTree((prev) => toggleInTree(prev));
  }, []);

  const handleStartSync = useCallback(async () => {
    try {
      const jobId = params['jobId'] ?? '';
      await api.runJob(jobId);
      navigate('jobs');
    } catch {
      setError(t('common.serviceUnavailable'));
    }
  }, [api, params, navigate, t]);

  // -- Summary stats --------------------------------------------------------

  const stats = useMemo(() => {
    if (!plan) return { toCopy: 0, toDelete: 0, toSkip: 0, conflicts: 0, excluded: 0 };
    return {
      toCopy: plan.toCopy.length,
      toDelete: plan.toDelete.length,
      toSkip: plan.toSkip.length,
      conflicts: plan.conflicts.length,
      excluded: excluded.size,
    };
  }, [plan, excluded]);

  // -- Render ---------------------------------------------------------------

  if (loading) {
    return (
      <section className="sv-page sv-page--compare" aria-busy="true" data-testid="page-compare">
        <div aria-live="polite" role="status">
          <p className="sv-loading">
            <span className="sv-spinner" aria-hidden="true" />
            {t('compareView.loading')}
          </p>
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="sv-page sv-page--compare" data-testid="page-compare">
        <ErrorState
          message={unavailableMessage(error)}
          onRetry={() => void loadPlan()}
          retryLabel={t('common.retry')}
        />
      </section>
    );
  }

  return (
    <section
      className="sv-page sv-page--compare sv-page--fill"
      aria-labelledby="compare-title"
      data-testid="page-compare"
    >
      {/* Page header */}
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title" id="compare-title">
            {t('compareView.title')}
          </h2>
        </div>
        <div className="sv-btn-group">
          <button
            type="button"
            className="sv-btn sv-btn--secondary"
            onClick={() => navigate('jobs')}
            aria-label={t('common.cancel')}
          >
            {t('common.cancel')}
          </button>
        </div>
      </div>

      {/* Legend */}
      <div className="sv-compare-legend" aria-label={t('compareView.legend')}>
        {(['new', 'modified', 'deleted', 'unchanged', 'conflict'] as FileStatus[]).map((s) => (
          <span key={s} className="sv-compare-legend__item">
            <span className={`sv-compare-legend__badge ${STATUS_CLASSES[s]}`} aria-hidden="true">
              {STATUS_ICONS[s]}
            </span>
            <span>{t(`compareView.status.${s}`)}</span>
          </span>
        ))}
      </div>

      {/* Split panels */}
      <div className="sv-compare-panels">
        <FileTreePanel
          label={t('compareView.source')}
          tree={sourceTree}
          excluded={excluded}
          onToggleExclude={handleToggleExclude}
          onToggleExpand={handleToggleExpand}
        />
        <FileTreePanel
          label={t('compareView.destination')}
          tree={destTree}
          excluded={excluded}
          onToggleExclude={handleToggleExclude}
          onToggleExpand={handleToggleExpand}
        />
      </div>

      {/* Summary + action bar */}
      <div className="sv-compare-action-bar">
        <span
          className="sv-compare-action-bar__summary"
          aria-live="polite"
          data-testid="compare-summary"
        >
          {t('compareView.summary', {
            copy: stats.toCopy,
            delete: stats.toDelete,
            skip: stats.toSkip,
            conflicts: stats.conflicts,
            excluded: stats.excluded,
          })}
        </span>
        <button
          type="button"
          className="sv-btn sv-btn--primary"
          onClick={() => void handleStartSync()}
          disabled={stats.toCopy === 0 && stats.toDelete === 0}
          aria-label={t('compareView.startSync')}
        >
          {t('compareView.startSync')}
        </button>
      </div>
    </section>
  );
}
