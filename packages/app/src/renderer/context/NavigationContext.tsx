// ---------------------------------------------------------------------------
// SyncVault — Navigation Context (simple page routing without router library)
// ---------------------------------------------------------------------------

import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../components/ConfirmDialog.js';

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
  /** True while the current page holds input that is not saved yet. */
  unsavedWork: boolean;
  /**
   * A page with unsaved input registers the question to ask before it is
   * left (review 2026-11-12 #31); `null` clears it. While set, `navigate`
   * asks first — Cancel, the sidebar and deep links all go through it.
   */
  setUnsavedWork: (confirmText: string | null) => void;
}

const defaultValue: NavigationContextValue = {
  currentPage: 'dashboard',
  navigate: () => {
    /* noop — overridden by provider */
  },
  params: {},
  unsavedWork: false,
  setUnsavedWork: () => {
    /* noop — overridden by provider */
  },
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
  // A ref, so `navigate` stays stable and reads the question set right before
  // it (a page clears it and navigates in the same handler).
  const unsavedRef = useRef<string | null>(null);
  const [unsavedWork, setUnsavedFlag] = useState(false);

  /**
   * Review 2026-11-12 #35: the leave question is SyncVault's own dialog. The
   * native window.confirm looked unlike every other question, gave the focus
   * nowhere back, and on Windows Electron could leave the form's text fields
   * without a caret after "Abbrechen". `navigate` stays synchronous for its
   * callers: the target waits here until the user answers; a second
   * navigation while asking replaces it.
   */
  const [pending, setPending] = useState<{
    page: Page;
    params: Record<string, string>;
    question: string;
  } | null>(null);

  const setUnsavedWork = useCallback((confirmText: string | null) => {
    unsavedRef.current = confirmText;
    setUnsavedFlag(confirmText !== null);
    // Nothing unsaved any more (a save finished meanwhile): a leave question
    // still open has nothing left to ask about.
    if (confirmText === null) setPending(null);
  }, []);

  const { t } = useTranslation();
  const go = useCallback((page: Page, nextParams: Record<string, string>) => {
    // The input belongs to the page being left.
    unsavedRef.current = null;
    setUnsavedFlag(false);
    setPending(null);
    setCurrentPage(page);
    setParams(nextParams);
  }, []);

  const navigate = useCallback(
    (page: Page, nextParams?: Record<string, string>) => {
      const question = unsavedRef.current;
      if (question !== null) {
        setPending({ page, params: nextParams ?? {}, question });
        return;
      }
      go(page, nextParams ?? {});
    },
    [go],
  );

  const leave = useCallback(() => {
    if (pending === null) return;
    setPending(null);
    go(pending.page, pending.params);
  }, [go, pending]);

  const value = useMemo<NavigationContextValue>(
    () => ({ currentPage, navigate, params, unsavedWork, setUnsavedWork }),
    [currentPage, navigate, params, unsavedWork, setUnsavedWork],
  );

  return (
    <NavigationContext.Provider value={value}>
      {children}
      {pending !== null && (
        <ConfirmDialog
          variant="danger"
          title={t('nav.leaveConfirmTitle')}
          message={pending.question}
          confirmLabel={t('nav.leaveConfirmOk')}
          cancelLabel={t('common.cancel')}
          onConfirm={leave}
          onCancel={() => setPending(null)}
        />
      )}
    </NavigationContext.Provider>
  );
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

/**
 * Unsaved-input state of the current page. Unlike `useNavigation` it works
 * outside a provider too (it then reports nothing unsaved), so a component
 * such as the service notice can read it in isolation.
 */
export function useUnsavedWork(): Pick<NavigationContextValue, 'unsavedWork' | 'setUnsavedWork'> {
  const { unsavedWork, setUnsavedWork } = useContext(NavigationContext);
  return { unsavedWork, setUnsavedWork };
}
