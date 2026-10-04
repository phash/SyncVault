/**
 * SyncVault — Tabs Component
 *
 * Accessible tab bar following WAI-ARIA Tabs pattern.
 * Supports keyboard navigation (Left/Right arrows, Home/End).
 */

import React, { useCallback, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';

export interface TabItem {
  key: string;
  label: string;
  /** Optional numeric badge shown next to the label */
  badge?: number;
  /** aria-label for the badge span */
  badgeLabel?: string;
  /** Whether this tab is disabled */
  disabled?: boolean;
}

export interface TabsProps {
  tabs: TabItem[];
  activeTab: string;
  onTabChange: (key: string) => void;
  /** Content rendered for the active tab panel */
  children: React.ReactNode;
  /** id prefix for generated ids — defaults to React.useId() result */
  idPrefix?: string;
  /** Extra class name for the root element */
  className?: string;
  /** Accessible name of the tab list (APP-29: never a hard-coded English "Tabs"). */
  label?: string;
}

export function Tabs({
  tabs,
  activeTab,
  onTabChange,
  children,
  idPrefix,
  className,
  label,
}: TabsProps): React.JSX.Element {
  const { t } = useTranslation();
  const autoId = useId();
  const prefix = idPrefix ?? `tabs-${autoId.replace(/:/g, '')}`;
  const tablistRef = useRef<HTMLDivElement>(null);

  const tabId = (key: string): string => `${prefix}-tab-${key}`;
  const panelId = (key: string): string => `${prefix}-panel-${key}`;

  /** Arrow-key / Home / End keyboard navigation within the tab list */
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>, currentKey: string) => {
      const enabledTabs = tabs.filter((t) => !t.disabled);
      const currentIdx = enabledTabs.findIndex((t) => t.key === currentKey);
      let targetIdx = -1;

      switch (e.key) {
        case 'ArrowRight':
          e.preventDefault();
          targetIdx = (currentIdx + 1) % enabledTabs.length;
          break;
        case 'ArrowLeft':
          e.preventDefault();
          targetIdx = (currentIdx - 1 + enabledTabs.length) % enabledTabs.length;
          break;
        case 'Home':
          e.preventDefault();
          targetIdx = 0;
          break;
        case 'End':
          e.preventDefault();
          targetIdx = enabledTabs.length - 1;
          break;
        default:
          return;
      }

      const target = enabledTabs[targetIdx];
      if (target) {
        onTabChange(target.key);
        // Move DOM focus to newly activated tab
        const btn = tablistRef.current?.querySelector<HTMLButtonElement>(`#${tabId(target.key)}`);
        btn?.focus();
      }
    },
    [tabs, onTabChange, tabId],
  );

  return (
    <div className={`sv-tabs${className ? ` ${className}` : ''}`}>
      {/* Tab bar */}
      <div
        ref={tablistRef}
        role="tablist"
        className="sv-tabs__bar"
        aria-label={label ?? t('common.sections')}
      >
        {tabs.map((tab) => {
          const isActive = tab.key === activeTab;
          return (
            <button
              key={tab.key}
              id={tabId(tab.key)}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-controls={panelId(tab.key)}
              disabled={tab.disabled}
              className={`sv-tabs__tab${isActive ? ' sv-tabs__tab--active' : ''}`}
              tabIndex={isActive ? 0 : -1}
              data-testid={`tab-${tab.key}`}
              onClick={() => !tab.disabled && onTabChange(tab.key)}
              onKeyDown={(e) => handleKeyDown(e, tab.key)}
            >
              {tab.label}
              {tab.badge !== undefined && (
                <span
                  className="sv-tabs__tab-badge"
                  aria-label={tab.badgeLabel ?? String(tab.badge)}
                >
                  {tab.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Tab panel — always render all panels; hidden ones are aria-hidden */}
      {tabs.map((tab) => {
        const isActive = tab.key === activeTab;
        return (
          <div
            key={tab.key}
            id={panelId(tab.key)}
            role="tabpanel"
            aria-labelledby={tabId(tab.key)}
            hidden={!isActive}
            className="sv-tabs__panel"
            tabIndex={0}
          >
            {isActive && children}
          </div>
        );
      })}
    </div>
  );
}
