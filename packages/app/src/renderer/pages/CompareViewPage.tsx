// ---------------------------------------------------------------------------
// SyncVault — Compare View Page (Phase 5.1)
// ---------------------------------------------------------------------------
// Split-panel source/destination file tree with colour-coded diff actions.
// Users can de-select individual files before starting a sync.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SyncPlan } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useNavigation } from '../context/NavigationContext.js';
import { ErrorState } from '../components/ui/ErrorState.js';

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

const STATUS_STYLES: Record<FileStatus, React.CSSProperties> = {
  new: { color: 'var(--sv-status-success, #22c55e)' },
  modified: { color: 'var(--sv-status-warning, #eab308)' },
  deleted: { color: 'var(--sv-status-error, #ef4444)' },
  unchanged: { color: 'var(--sv-text-muted, #9ca3af)' },
  conflict: { color: 'var(--sv-accent, #6366f1)' },
};

const STATUS_ICONS: Record<FileStatus, string> = {
  new: '+',
  modified: '~',
  deleted: '-',
  unchanged: ' ',
  conflict: '!',
};

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const unit = units[i] ?? 'B';
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${unit}`;
}

/** Build a tree from a flat list of actions with their statuses. */
export function buildTree(
  entries: Array<{ path: string; status: FileStatus; size: number; mtime: number }>,
): TreeNode[] {
  const root: TreeNode[] = [];
  const dirMap = new Map<string, TreeNode>();

  // Sort entries for deterministic order.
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
        // Leaf node (file).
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
        // Directory node — create if it doesn't exist yet.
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
  const sourceEntries: Array<{ path: string; status: FileStatus; size: number; mtime: number }> = [];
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
// Styles
// ---------------------------------------------------------------------------

const pageStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  gap: 'var(--sv-space-4, 16px)',
};

const headerStyle: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  flexShrink: 0,
};

const splitPanelStyle: React.CSSProperties = {
  display: 'flex',
  gap: 'var(--sv-space-4, 16px)',
  flex: 1,
  overflow: 'hidden',
};

const panelStyle: React.CSSProperties = {
  flex: 1,
  display: 'flex',
  flexDirection: 'column',
  border: '1px solid var(--sv-border-subtle, #e5e7eb)',
  borderRadius: 'var(--sv-radius-md, 8px)',
  overflow: 'hidden',
};

const panelHeaderStyle: React.CSSProperties = {
  padding: 'var(--sv-space-3, 12px) var(--sv-space-4, 16px)',
  fontWeight: 600,
  borderBottom: '1px solid var(--sv-border-subtle, #e5e7eb)',
  background: 'var(--sv-surface-raised, #f9fafb)',
  fontSize: 'var(--sv-font-size-sm, 14px)',
};

const treeContainerStyle: React.CSSProperties = {
  flex: 1,
  overflow: 'auto',
  padding: 0,
};

const treeItemStyle = (depth: number, focused: boolean): React.CSSProperties => ({
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--sv-space-2, 8px)',
  padding: `var(--sv-space-1, 4px) var(--sv-space-3, 12px)`,
  paddingLeft: `${12 + depth * 20}px`,
  cursor: 'pointer',
  background: focused ? 'var(--sv-accent-subtle, #e0e7ff)' : 'transparent',
  fontSize: 'var(--sv-font-size-sm, 14px)',
  lineHeight: '1.5',
  minHeight: '32px',
  outline: focused ? '2px solid var(--sv-accent, #6366f1)' : 'none',
  outlineOffset: '-2px',
  borderRadius: '2px',
});

const toolbarStyle: React.CSSProperties = {
  display: 'flex',
  gap: 'var(--sv-space-3, 12px)',
  alignItems: 'center',
  flexShrink: 0,
  padding: 'var(--sv-space-3, 12px) 0',
  borderTop: '1px solid var(--sv-border-subtle, #e5e7eb)',
};

const legendStyle: React.CSSProperties = {
  display: 'flex',
  gap: 'var(--sv-space-4, 16px)',
  fontSize: 'var(--sv-font-size-xs, 12px)',
  color: 'var(--sv-text-muted, #6b7280)',
};

const legendItemStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--sv-space-1, 4px)',
};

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
  const treeRef = useRef<HTMLUListElement>(null);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      let nextIndex = focusedIndex;

      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          nextIndex = Math.min(focusedIndex + 1, flatNodes.length - 1);
          break;
        case 'ArrowUp':
          e.preventDefault();
          nextIndex = Math.max(focusedIndex - 1, 0);
          break;
        case 'ArrowRight': {
          e.preventDefault();
          const currentNode = flatNodes[focusedIndex];
          if (currentNode?.isDirectory && !currentNode.expanded) {
            onToggleExpand(currentNode.path);
          }
          break;
        }
        case 'ArrowLeft': {
          e.preventDefault();
          const currentNode = flatNodes[focusedIndex];
          if (currentNode?.isDirectory && currentNode.expanded) {
            onToggleExpand(currentNode.path);
          }
          break;
        }
        case ' ': {
          e.preventDefault();
          const currentNodeSpace = flatNodes[focusedIndex];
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
          nextIndex = flatNodes.length - 1;
          break;
        default:
          return;
      }

      setFocusedIndex(nextIndex);
    },
    [flatNodes, focusedIndex, onToggleExclude, onToggleExpand],
  );

  return (
    <div style={panelStyle}>
      <div style={panelHeaderStyle}>{label}</div>
      <div style={treeContainerStyle}>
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
          {flatNodes.map((node, index) => {
            const isExcluded = excluded.has(node.path);
            const isFocused = index === focusedIndex;
            const statusStyle = STATUS_STYLES[node.status];
            const statusIcon = STATUS_ICONS[node.status];

            return (
              <li
                key={node.path}
                role="treeitem"
                aria-expanded={node.isDirectory ? node.expanded : undefined}
                aria-selected={!node.isDirectory ? !isExcluded : true}
                aria-level={node.depth + 1}
                aria-label={`${node.name} ${t(`compareView.status.${node.status}`)}`}
                style={treeItemStyle(node.depth, isFocused)}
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
                  <span aria-hidden="true">{node.expanded ? '\u25BE' : '\u25B8'}</span>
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
                <span style={statusStyle} aria-hidden="true">
                  [{statusIcon}]
                </span>
                <span
                  style={{
                    flex: 1,
                    textDecoration: isExcluded ? 'line-through' : 'none',
                    opacity: isExcluded ? 0.5 : 1,
                    ...statusStyle,
                  }}
                >
                  {node.name}
                </span>
                {!node.isDirectory && (
                  <span style={{ color: 'var(--sv-text-muted, #6b7280)', fontSize: 'var(--sv-font-size-xs, 12px)' }}>
                    {formatBytes(node.size)}
                  </span>
                )}
              </li>
            );
          })}
          {flatNodes.length === 0 && (
            <li role="treeitem" aria-selected={false} style={{ padding: 'var(--sv-space-4, 16px)', color: 'var(--sv-text-muted, #6b7280)' }}>
              {t('compareView.noFiles')}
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
          message={error}
          onRetry={() => void loadPlan()}
          retryLabel={t('common.retry')}
        />
      </section>
    );
  }

  return (
    <section className="sv-page sv-page--compare" style={pageStyle} data-testid="page-compare">
      {/* ── Header ──────────────────────────────────────────────────── */}
      <div style={headerStyle}>
        <h2 className="sv-page__title">{t('compareView.title')}</h2>
        <button
          type="button"
          className="sv-btn sv-btn--secondary"
          onClick={() => navigate('jobs')}
          aria-label={t('common.cancel')}
        >
          {t('common.cancel')}
        </button>
      </div>

      {/* ── Legend ───────────────────────────────────────────────────── */}
      <div style={legendStyle} aria-label={t('compareView.legend')}>
        <span style={legendItemStyle}>
          <span style={STATUS_STYLES.new} aria-hidden="true">[+]</span>
          <span>{t('compareView.status.new')}</span>
        </span>
        <span style={legendItemStyle}>
          <span style={STATUS_STYLES.modified} aria-hidden="true">[~]</span>
          <span>{t('compareView.status.modified')}</span>
        </span>
        <span style={legendItemStyle}>
          <span style={STATUS_STYLES.deleted} aria-hidden="true">[-]</span>
          <span>{t('compareView.status.deleted')}</span>
        </span>
        <span style={legendItemStyle}>
          <span style={STATUS_STYLES.unchanged} aria-hidden="true">[ ]</span>
          <span>{t('compareView.status.unchanged')}</span>
        </span>
        <span style={legendItemStyle}>
          <span style={STATUS_STYLES.conflict} aria-hidden="true">[!]</span>
          <span>{t('compareView.status.conflict')}</span>
        </span>
      </div>

      {/* ── Split panels ────────────────────────────────────────────── */}
      <div style={splitPanelStyle}>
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

      {/* ── Summary + Actions ───────────────────────────────────────── */}
      <div style={toolbarStyle}>
        <span aria-live="polite" data-testid="compare-summary">
          {t('compareView.summary', {
            copy: stats.toCopy,
            delete: stats.toDelete,
            skip: stats.toSkip,
            conflicts: stats.conflicts,
            excluded: stats.excluded,
          })}
        </span>
        <span style={{ flex: 1 }} />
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
