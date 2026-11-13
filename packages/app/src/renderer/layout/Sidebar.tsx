import React, { useEffect, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Page } from '../context/NavigationContext.js';
import { useWebSocketStatus } from '../hooks/useWebSocket.js';

/** @deprecated Use Page from NavigationContext instead */
export type PageId = Page;

export interface SidebarProps {
  collapsed: boolean;
  onToggle: () => void;
  activePage?: Page;
  onNavigate?: (page: Page, params?: Record<string, string>) => void;
  /** APP-21: version of an available update — badges the Update nav item. */
  updateAvailableVersion?: string | null;
}

/** Breakpoint below which the sidebar auto-collapses. */
const AUTO_COLLAPSE_WIDTH = 1100;

interface NavItem {
  id: PageId;
  labelKey: string;
  icon: string;
  shortcutKey: string;
}

// K1/W2 (audit v0.4.2): shortcuts now follow the visible order (Ctrl+N
// lands on the Nth visible item). Help entry added — HelpPage used to be
// orphaned.
const NAV_ITEMS: NavItem[] = [
  { id: 'dashboard', labelKey: 'nav.dashboard', icon: 'grid', shortcutKey: '1' },
  { id: 'jobs', labelKey: 'nav.jobs', icon: 'briefcase', shortcutKey: '2' },
  { id: 'logs', labelKey: 'nav.logs', icon: 'list', shortcutKey: '3' },
  { id: 'photo-sync', labelKey: 'nav.photoSync', icon: 'camera', shortcutKey: '4' },
  { id: 'undo', labelKey: 'nav.undo', icon: 'undo', shortcutKey: '5' },
  { id: 'settings', labelKey: 'nav.settings', icon: 'settings', shortcutKey: '6' },
  { id: 'update', labelKey: 'nav.update', icon: 'refresh', shortcutKey: '7' },
  { id: 'help', labelKey: 'nav.help', icon: 'help', shortcutKey: '8' },
];

/** SVG icon map — minimal, clean line icons */
function NavIcon({ name, className }: { name: string; className?: string }): React.JSX.Element {
  const cls = className ?? '';
  switch (name) {
    case 'grid':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 18 18"
          fill="none"
          aria-hidden="true"
          className={cls}
        >
          <rect x="2" y="2" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
          <rect
            x="10"
            y="2"
            width="6"
            height="6"
            rx="1.5"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <rect
            x="2"
            y="10"
            width="6"
            height="6"
            rx="1.5"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <rect
            x="10"
            y="10"
            width="6"
            height="6"
            rx="1.5"
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
      );
    case 'briefcase':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 18 18"
          fill="none"
          aria-hidden="true"
          className={cls}
        >
          <rect x="2" y="6" width="14" height="10" rx="2" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M6 6V4.5A1.5 1.5 0 0 1 7.5 3h3A1.5 1.5 0 0 1 12 4.5V6"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <line x1="2" y1="11" x2="16" y2="11" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
    case 'list':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 18 18"
          fill="none"
          aria-hidden="true"
          className={cls}
        >
          <line
            x1="6"
            y1="4.5"
            x2="16"
            y2="4.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <line
            x1="6"
            y1="9"
            x2="16"
            y2="9"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <line
            x1="6"
            y1="13.5"
            x2="16"
            y2="13.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <circle cx="3" cy="4.5" r="1" fill="currentColor" />
          <circle cx="3" cy="9" r="1" fill="currentColor" />
          <circle cx="3" cy="13.5" r="1" fill="currentColor" />
        </svg>
      );
    case 'camera':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 18 18"
          fill="none"
          aria-hidden="true"
          className={cls}
        >
          <path
            d="M2 6.5h14a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            d="M6 6.5l1.5-2h3L12 6.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="9" cy="10.5" r="2.5" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
    case 'undo':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 18 18"
          fill="none"
          aria-hidden="true"
          className={cls}
        >
          <path
            d="M3 9a6 6 0 1 1 .84 3.12"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M3 5v4h4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'settings':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 18 18"
          fill="none"
          aria-hidden="true"
          className={cls}
        >
          <circle cx="9" cy="9" r="2.5" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M9 1.5a1 1 0 0 1 1 .86l.17 1.17a5.6 5.6 0 0 1 1.23.51l.97-.66a1 1 0 0 1 1.3.14l.81.81a1 1 0 0 1 .14 1.3l-.66.97c.21.38.38.8.51 1.23l1.17.17A1 1 0 0 1 16.5 9a1 1 0 0 1-.86 1l-1.17.17a5.6 5.6 0 0 1-.51 1.23l.66.97a1 1 0 0 1-.14 1.3l-.81.81a1 1 0 0 1-1.3.14l-.97-.66c-.38.21-.8.38-1.23.51l-.17 1.17A1 1 0 0 1 9 16.5a1 1 0 0 1-1-.86l-.17-1.17a5.6 5.6 0 0 1-1.23-.51l-.97.66a1 1 0 0 1-1.3-.14l-.81-.81a1 1 0 0 1-.14-1.3l.66-.97a5.6 5.6 0 0 1-.51-1.23L2.36 10A1 1 0 0 1 1.5 9a1 1 0 0 1 .86-1l1.17-.17c.13-.43.3-.85.51-1.23l-.66-.97a1 1 0 0 1 .14-1.3l.81-.81a1 1 0 0 1 1.3-.14l.97.66c.38-.21.8-.38 1.23-.51L8 2.36A1 1 0 0 1 9 1.5z"
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
      );
    case 'refresh':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 18 18"
          fill="none"
          aria-hidden="true"
          className={cls}
        >
          <path
            d="M15 9A6 6 0 1 1 9 3h3.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M12.5 3l.5 3 3-.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'help':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 18 18"
          fill="none"
          aria-hidden="true"
          className={cls}
        >
          <circle cx="9" cy="9" r="7" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M7 7a2 2 0 1 1 3 1.5c-.6.4-1 .8-1 1.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <circle cx="9" cy="13" r="0.75" fill="currentColor" />
        </svg>
      );
    default:
      return (
        <span aria-hidden="true" className={cls}>
          •
        </span>
      );
  }
}

/** Chevron icon for collapse toggle */
function ChevronIcon({ right }: { right: boolean }): React.JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{
        transform: right ? 'rotate(0deg)' : 'rotate(180deg)',
        transition: 'transform var(--sv-duration-normal) var(--sv-ease-standard)',
      }}
    >
      <path
        d="M6 4l4 4-4 4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Sidebar({
  collapsed,
  onToggle,
  activePage = 'dashboard',
  onNavigate,
  updateAvailableVersion = null,
}: SidebarProps): React.JSX.Element {
  const { t } = useTranslation();
  // #24: the status only — the Sidebar does not re-render on progress frames.
  const { isConnected } = useWebSocketStatus();
  const [version, setVersion] = useState<string | null>(null);

  useEffect(() => {
    if (window.syncvault?.app?.getVersion) {
      void window.syncvault.app.getVersion().then(setVersion);
    }
  }, []);

  // Review 2026-11-12 #98: the narrow-window rule only sets a default. It
  // collapses the sidebar when the window crosses below the breakpoint, and
  // expands it again on widening only if that collapse was automatic. An
  // explicit click always wins until the next crossing — before, an internal
  // "auto collapsed" flag plus a CSS !important width made the expand button
  // do nothing below 1100 px.
  const collapsedRef = useRef(collapsed);
  const onToggleRef = useRef(onToggle);
  const autoCollapsedRef = useRef(false);
  useLayoutEffect(() => {
    collapsedRef.current = collapsed;
    onToggleRef.current = onToggle;
  });

  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${AUTO_COLLAPSE_WIDTH - 1}px)`);
    const handleChange = (e: { matches: boolean }): void => {
      if (e.matches && !collapsedRef.current) {
        autoCollapsedRef.current = true;
        onToggleRef.current();
      } else if (!e.matches && collapsedRef.current && autoCollapsedRef.current) {
        autoCollapsedRef.current = false;
        onToggleRef.current();
      }
    };
    handleChange(mq);
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);

  const handleToggleClick = useCallback((): void => {
    autoCollapsedRef.current = false;
    onToggle();
  }, [onToggle]);

  const isCollapsed = collapsed;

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
      className={`sv-sidebar${isCollapsed ? ' sv-sidebar--collapsed' : ''}`}
      aria-label={t('common.sidebar')}
      data-testid="sidebar"
    >
      {/* App brand */}
      <div className="sv-sidebar__brand" aria-hidden={isCollapsed}>
        <div className="sv-sidebar__brand-icon" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 22 22" fill="none">
            <rect x="1" y="1" width="20" height="20" rx="5" fill="var(--sv-accent)" />
            <path
              d="M7 11l3 3 5-6"
              stroke="white"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
        {!isCollapsed && <span className="sv-sidebar__brand-name">SyncVault</span>}
      </div>

      {/* Navigation */}
      <nav className="sv-sidebar__nav" aria-label={t('common.mainNavigation')}>
        {NAV_ITEMS.map((item) => {
          const isActive = activePage === item.id;
          const label = t(item.labelKey);
          const showUpdateBadge = item.id === 'update' && updateAvailableVersion !== null;
          return (
            <button
              key={item.id}
              type="button"
              className={`sv-sidebar__nav-item${isActive ? ' sv-sidebar__nav-item--active' : ''}`}
              onClick={() => onNavigate?.(item.id)}
              aria-current={isActive ? 'page' : undefined}
              title={
                isCollapsed ? `${label} (Ctrl+${item.shortcutKey})` : `Ctrl+${item.shortcutKey}`
              }
              data-testid={`nav-${item.id}`}
            >
              <NavIcon name={item.icon} className="sv-sidebar__nav-icon" />
              {!isCollapsed && <span className="sv-sidebar__nav-label">{label}</span>}
              {isCollapsed && <span className="sv-sr-only">{label}</span>}
              {showUpdateBadge && (
                <>
                  <span
                    className="sv-sidebar__nav-badge"
                    aria-hidden="true"
                    data-testid="nav-update-badge"
                  >
                    1
                  </span>
                  <span className="sv-sr-only">
                    {t('update.availableBadge', { version: updateAvailableVersion })}
                  </span>
                </>
              )}
            </button>
          );
        })}
      </nav>

      {/* Spacer */}
      <div className="sv-sidebar__spacer" />

      {/* Service status — APP-8: driven by the live WebSocket connection
          (it used to say "running" unconditionally). Glyph + text per state;
          WCAG: never colour alone. */}
      <div className="sv-sidebar__status" role="status" aria-label={t('common.serviceStatus')}>
        <span
          className={`sv-sidebar__status-dot ${isConnected ? 'sv-sidebar__status-dot--running' : 'sv-sidebar__status-dot--stopped'}`}
          aria-hidden="true"
        >
          {isConnected ? '' : '!'}
        </span>
        <span className={isCollapsed ? 'sv-sr-only' : 'sv-sidebar__status-text'}>
          {isConnected ? t('common.serviceRunning') : t('common.serviceUnreachable')}
        </span>
      </div>

      {/* Version */}
      {version && (
        // Review 2026-11-12 #180: an aria-label on a plain div is never
        // announced — the prefix is real (sr-only) text instead.
        <div className="sv-sidebar__version">
          {isCollapsed ? (
            <span className="sv-sr-only">{`${t('settings.version')} ${version}`}</span>
          ) : (
            <span className="sv-sidebar__version-text">
              <span className="sv-sr-only">{`${t('settings.version')} `}</span>v{version}
            </span>
          )}
        </div>
      )}

      {/* Collapse toggle */}
      <button
        type="button"
        className="sv-sidebar__toggle"
        onClick={handleToggleClick}
        aria-expanded={!isCollapsed}
        aria-label={isCollapsed ? t('common.expandSidebar') : t('common.collapseSidebar')}
        data-testid="sidebar-toggle"
      >
        <ChevronIcon right={isCollapsed} />
        {!isCollapsed && (
          <span className="sv-sidebar__toggle-label" aria-hidden="true">
            {t('common.collapse')}
          </span>
        )}
      </button>
    </aside>
  );
}
