import React, { useEffect, useCallback, useState } from 'react';

export type PageId = 'dashboard' | 'jobs' | 'logs' | 'settings' | 'compare-view' | 'undo' | 'photo-sync';

export interface SidebarProps {
  collapsed: boolean;
  onToggle: () => void;
  activePage?: PageId;
  onNavigate?: (page: PageId) => void;
}

/** Breakpoint below which the sidebar auto-collapses. */
const AUTO_COLLAPSE_WIDTH = 1100;

interface NavItem {
  id: PageId;
  label: string;
  icon: string;
  shortcutKey: string;
}

const NAV_ITEMS: NavItem[] = [
  { id: 'dashboard', label: 'Dashboard', icon: '\u25A3', shortcutKey: '1' },
  { id: 'jobs', label: 'Jobs', icon: '\u21C4', shortcutKey: '2' },
  { id: 'logs', label: 'Logs', icon: '\u2630', shortcutKey: '3' },
  { id: 'photo-sync', label: 'Photo Sync', icon: '\uD83D\uDCF7', shortcutKey: '6' },
  { id: 'undo', label: 'Undo', icon: '\u21B6', shortcutKey: '5' },
  { id: 'settings', label: 'Settings', icon: '\u2699', shortcutKey: '4' },
];

const sidebarStyle = (collapsed: boolean): React.CSSProperties => ({
  display: 'flex',
  flexDirection: 'column',
  width: collapsed ? '56px' : '240px',
  background: 'var(--sv-surface-sidebar)',
  borderRight: '1px solid var(--sv-border-subtle)',
  transition: `width var(--sv-duration-normal) var(--sv-ease-standard)`,
  overflow: 'hidden',
  flexShrink: 0,
  fontFamily: 'var(--sv-font-family)',
});

const navStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--sv-space-1)',
  padding: 'var(--sv-space-2)',
  flex: 1,
};

const navItemStyle = (active: boolean): React.CSSProperties => ({
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--sv-space-3)',
  padding: 'var(--sv-space-2) var(--sv-space-3)',
  borderRadius: 'var(--sv-radius-sm)',
  border: 'none',
  cursor: 'pointer',
  fontFamily: 'var(--sv-font-family)',
  fontSize: 'var(--sv-font-size-md)',
  color: active ? 'var(--sv-accent)' : 'var(--sv-text-secondary)',
  background: active ? 'var(--sv-accent-subtle)' : 'transparent',
  fontWeight: active ? 600 : 400,
  textAlign: 'left' as const,
  whiteSpace: 'nowrap' as const,
  overflow: 'hidden',
  transition: `background var(--sv-duration-fast), color var(--sv-duration-fast)`,
  minHeight: '36px',
});

const navIconStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-lg)',
  flexShrink: 0,
  width: '20px',
  textAlign: 'center',
};

const toggleButtonStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 'var(--sv-space-2)',
  margin: 'var(--sv-space-2)',
  border: 'none',
  background: 'transparent',
  cursor: 'pointer',
  color: 'var(--sv-text-secondary)',
  borderRadius: 'var(--sv-radius-sm)',
  fontSize: 'var(--sv-font-size-md)',
  fontFamily: 'var(--sv-font-family)',
  minHeight: '32px',
};

const statusStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--sv-space-2)',
  padding: 'var(--sv-space-3)',
  borderTop: '1px solid var(--sv-border-subtle)',
  fontSize: 'var(--sv-font-size-xs)',
  color: 'var(--sv-text-muted)',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
};

const statusDotStyle: React.CSSProperties = {
  width: '8px',
  height: '8px',
  borderRadius: '50%',
  background: 'var(--sv-status-success)',
  flexShrink: 0,
};

export function Sidebar({
  collapsed,
  onToggle,
  activePage = 'dashboard',
  onNavigate,
}: SidebarProps): React.JSX.Element {
  const [autoCollapsed, setAutoCollapsed] = useState(false);

  // Auto-collapse sidebar when window is narrow
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${AUTO_COLLAPSE_WIDTH - 1}px)`);
    const handleChange = (e: MediaQueryListEvent | MediaQueryList): void => {
      setAutoCollapsed(e.matches);
      if (e.matches && !collapsed) {
        onToggle();
      }
    };
    // Check on mount
    handleChange(mq);
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
    // We intentionally only run on mount/unmount — collapsed/onToggle are stable
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isCollapsed = collapsed || autoCollapsed;

  const handleKeyboardShortcut = useCallback(
    (e: KeyboardEvent) => {
      if (!e.ctrlKey) return;

      const item = NAV_ITEMS.find((nav) => nav.shortcutKey === e.key);
      if (item && onNavigate) {
        e.preventDefault();
        onNavigate(item.id);
      }
    },
    [onNavigate],
  );

  useEffect(() => {
    document.addEventListener('keydown', handleKeyboardShortcut);
    return () => document.removeEventListener('keydown', handleKeyboardShortcut);
  }, [handleKeyboardShortcut]);

  return (
    <aside
      style={sidebarStyle(isCollapsed)}
      role="navigation"
      aria-label="Main navigation"
      data-testid="sidebar"
    >
      <nav style={navStyle} aria-label="Main navigation">
        {NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            style={navItemStyle(activePage === item.id)}
            onClick={() => onNavigate?.(item.id)}
            aria-current={activePage === item.id ? 'page' : undefined}
            title={isCollapsed ? `${item.label} (Ctrl+${item.shortcutKey})` : undefined}
            type="button"
          >
            <span aria-hidden="true" style={navIconStyle}>
              {item.icon}
            </span>
            {!isCollapsed && <span>{item.label}</span>}
            {isCollapsed && <span className="sr-only">{item.label}</span>}
          </button>
        ))}
      </nav>

      <div style={statusStyle} role="status" aria-label="Service status">
        <span style={statusDotStyle} aria-hidden="true" />
        {!isCollapsed && <span>Service running</span>}
        {isCollapsed && <span className="sr-only">Service running</span>}
      </div>

      <button
        style={toggleButtonStyle}
        onClick={onToggle}
        aria-expanded={!isCollapsed}
        aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        type="button"
        data-testid="sidebar-toggle"
      >
        {isCollapsed ? '\u25B6' : '\u25C0'}
      </button>
    </aside>
  );
}
