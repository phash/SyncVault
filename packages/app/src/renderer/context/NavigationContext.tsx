// ---------------------------------------------------------------------------
// SyncVault — Navigation Context (simple page routing without router library)
// ---------------------------------------------------------------------------

import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

/** All navigable pages in the application. */
export type Page =
  | 'dashboard'
  | 'jobs'
  | 'job-editor'
  | 'logs'
  | 'settings'
  | 'compare-view'
  | 'undo'
  | 'photo-sync'
  | 'update'
  | 'help';

/** Navigation context shape. */
export interface NavigationContextValue {
  /** The currently active page. */
  currentPage: Page;
  /** Navigate to a different page, optionally passing route-level params. */
  navigate: (page: Page, params?: Record<string, string>) => void;
  /** Route-level parameters (e.g. `{ jobId: '...' }`). */
  params: Record<string, string>;
}

const defaultValue: NavigationContextValue = {
  currentPage: 'dashboard',
  navigate: () => {
    /* noop — overridden by provider */
  },
  params: {},
};

export const NavigationContext = createContext<NavigationContextValue>(defaultValue);

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface NavigationProviderProps {
  children: ReactNode;
  /** Optional initial page for testing / deep-links. */
  initialPage?: Page;
  /** Optional initial params. */
  initialParams?: Record<string, string>;
}

export function NavigationProvider({
  children,
  initialPage = 'dashboard',
  initialParams = {},
}: NavigationProviderProps): React.JSX.Element {
  const [currentPage, setCurrentPage] = useState<Page>(initialPage);
  const [params, setParams] = useState<Record<string, string>>(initialParams);

  const navigate = useCallback((page: Page, nextParams?: Record<string, string>) => {
    setCurrentPage(page);
    setParams(nextParams ?? {});
  }, []);

  const value = useMemo<NavigationContextValue>(
    () => ({ currentPage, navigate, params }),
    [currentPage, navigate, params],
  );

  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/**
 * Convenience hook to access the navigation context.
 * Throws when used outside of `<NavigationProvider>`.
 */
export function useNavigation(): NavigationContextValue {
  const ctx = useContext(NavigationContext);
  if (ctx === defaultValue) {
    throw new Error('useNavigation must be used within a <NavigationProvider>');
  }
  return ctx;
}
