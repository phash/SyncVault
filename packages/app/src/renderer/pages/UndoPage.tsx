// ---------------------------------------------------------------------------
// SyncVault — Undo / Restore Page (Redesigned)
// ---------------------------------------------------------------------------
// Lists undo history items and allows individual or batch restore.
// Includes auto-cleanup settings for age and size limits.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { UNDO_AGE_LIMIT_KEY, UNDO_SIZE_LIMIT_KEY } from '@syncvault/core';
import { ServiceApiError, useServiceApi } from '../hooks/useServiceApi.js';
import type { UndoPageItem } from '../hooks/useServiceApi.js';
import type { UndoOwner } from '@syncvault/core';
import { useServiceUnavailableMessage } from '../hooks/useServiceUnavailableMessage.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';
import { formatBytes, formatDate } from '../utils/format.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Review 2026-11-12 #14: the service pages (newest first) — one page at a
// time. Fetching the first 200 rows and paging them here left every entry
// past 200, the newest ones included, on no page.
const PAGE_SIZE = 20;

/** The service's unit for the size cap (core undo-retention). */
const MB = 1024 * 1024;
/** The longest search `GET /api/undo` accepts (`q`, maxLength 200). */
const UNDO_SEARCH_MAX_LENGTH = 200;

/** Review 2026-11-12 #57: the search asks the service after typing pauses. */
const SEARCH_DEBOUNCE_MS = 300;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Review 2026-11-12 #81: why a restore was refused, from the service's code.
 * Every failure used to read "Fehler bei der Wiederherstellung" — also a
 * recreated file (409), which no retry can ever restore over.
 */
type RestoreReason = 'targetExists' | 'backupGone' | 'notAllowed' | 'rateLimited' | 'other';

function restoreReason(code: string | undefined, status?: number): RestoreReason {
  if (code === 'target-exists') return 'targetExists';
  if (code === 'backup-gone' || code === 'expired' || code === 'not-found') return 'backupGone';
  if (status === 404 || status === 410) return 'backupGone';
  if (code === 'PATH_POLICY') return 'notAllowed';
  if (status === 429) return 'rateLimited';
  return 'other';
}

const RESTORE_ERROR_KEYS: Readonly<Record<RestoreReason, string>> = {
  targetExists: 'undo.restoreErrorTargetExists',
  backupGone: 'undo.restoreErrorBackupGone',
  notAllowed: 'undo.restoreErrorNotAllowed',
  rateLimited: 'undo.restoreErrorRateLimited',
  other: 'undo.restoreError',
};

/** Short labels for the breakdown of a partly failed batch. */
const RESTORE_REASON_KEYS: Readonly<Record<RestoreReason, string>> = {
  targetExists: 'undo.reasonTargetExists',
  backupGone: 'undo.reasonBackupGone',
  notAllowed: 'undo.reasonNotAllowed',
  rateLimited: 'undo.reasonOther',
  other: 'undo.reasonOther',
};

/** Extract filename from an original path. */
function fileName(originalPath: string): string {
  const segments = originalPath.replace(/\\/g, '/').split('/');
  return segments[segments.length - 1] ?? originalPath;
}

// ---------------------------------------------------------------------------
// Row sub-component (UI-01: memoized so a selection toggle only re-renders
// the affected row, not the whole list, and fileName is computed once)
// ---------------------------------------------------------------------------

interface UndoRowProps {
  item: UndoPageItem;
  isSelected: boolean;
  restoring: boolean;
  onToggleSelect: (id: string) => void;
  onRestore: (id: string) => void;
  t: TFunction;
}

const UndoRow = React.memo(function UndoRow({
  item,
  isSelected,
  restoring,
  onToggleSelect,
  onRestore,
  t,
}: UndoRowProps): React.JSX.Element {
  const name = useMemo(() => fileName(item.originalPath), [item.originalPath]);

  return (
    <tr
      className={`sv-table__row sv-table__row--clickable${isSelected ? ' sv-table__row--selected' : ''}`}
      aria-selected={isSelected}
      onClick={() => onToggleSelect(item.id)}
      data-testid={`undo-row-${item.id}`}
    >
      <td className="sv-table__td">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => onToggleSelect(item.id)}
          aria-label={t('undo.selectItem', { name })}
          onClick={(e) => e.stopPropagation()}
        />
      </td>
      <td className="sv-table__td" style={{ fontWeight: 500 }}>
        {name}
      </td>
      <td className="sv-table__td" title={item.originalPath}>
        <span
          style={{
            fontFamily: 'var(--sv-font-mono)',
            fontSize: 'var(--sv-font-size-xs)',
            color: 'var(--sv-text-muted)',
            wordBreak: 'break-all',
          }}
        >
          {item.originalPath}
        </span>
      </td>
      <td className="sv-table__td" style={{ whiteSpace: 'nowrap' }}>
        {typeof item.changedAt === 'number' ? (
          <time dateTime={new Date(item.changedAt).toISOString()}>
            {formatDate(item.changedAt)}
          </time>
        ) : (
          '—'
        )}
      </td>
      <td className="sv-table__td">{item.ownerName ?? '—'}</td>
      <td className="sv-table__td" style={{ whiteSpace: 'nowrap' }}>
        <time dateTime={new Date(item.expiresAt).toISOString()}>{formatDate(item.expiresAt)}</time>
      </td>
      <td
        className="sv-table__td"
        style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}
      >
        {formatBytes(item.size)}
      </td>
      <td className="sv-table__td">
        <span className={`sv-badge sv-badge--${item.action}`}>
          {item.action === 'overwrite' ? t('undo.actionOverwrite') : t('undo.actionDelete')}
        </span>
      </td>
      <td className="sv-table__td sv-table__td--actions">
        <button
          type="button"
          className="sv-btn sv-btn--secondary sv-btn--sm"
          onClick={(e) => {
            e.stopPropagation();
            onRestore(item.id);
          }}
          disabled={restoring}
          aria-label={t('undo.restoreItem', { name })}
        >
          {t('undo.restore')}
        </button>
      </td>
    </tr>
  );
});

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function UndoPage(): React.JSX.Element {
  const { t } = useTranslation();
  // Review 2026-11-12 #99: the words for "not reachable" depend on the mode.
  const unavailableMessage = useServiceUnavailableMessage();
  const api = useServiceApi();

  // -- State ----------------------------------------------------------------

  const [items, setItems] = useState<UndoPageItem[]>([]);
  /** Number and size of ALL entries, as the service counts them. */
  const [total, setTotal] = useState(0);
  const [totalSize, setTotalSize] = useState(0);
  const loadedOnce = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [restoring, setRestoring] = useState(false);
  /** The selection waiting for the user's yes (#81), with its overwrite count. */
  const [pendingBatch, setPendingBatch] = useState<{
    ids: string[];
    overwrites: number;
    /** #55: entries the next run of their job takes back. */
    reversed: number;
  } | null>(null);
  /** #56 / #55: a single restore waiting for the user's yes. */
  const [pendingSingle, setPendingSingle] = useState<UndoPageItem | null>(null);
  /** #57: what the search field holds, and what the list was asked for. */
  const [search, setSearch] = useState('');
  const queryRef = useRef('');
  /** The search the shown list answers (queryRef, for rendering). */
  const [activeQuery, setActiveQuery] = useState('');
  /** #57: the owners the list can be narrowed to, and the chosen one ('' = all). */
  const [owners, setOwners] = useState<UndoOwner[]>([]);
  const [ownerFilter, setOwnerFilter] = useState('');
  const ownerRef = useRef('');
  const [page, setPage] = useState(0);
  const [statusMessage, setStatusMessage] = useState<{ text: string; isError: boolean } | null>(
    null,
  );

  // Cleanup settings
  // Review 2026-11-12 #13: the service applies both. Kept as typed text so
  // an empty size can mean "no limit" (the default) and a bad value can be
  // named instead of silently becoming NaN.
  const [ageLimitDays, setAgeLimitDays] = useState('30');
  const [sizeLimitMb, setSizeLimitMb] = useState('');
  const [savingCleanup, setSavingCleanup] = useState(false);
  // Review 2026-11-12 #77: the fields show the STORED limits only once they
  // were read — saving defaults over unread values deleted restore copies.
  const [cleanupLoad, setCleanupLoad] = useState<'loading' | 'loaded' | 'failed'>('loading');
  /** The limits as stored, to tell a lowering save from a harmless one (#42). */
  const savedCleanupRef = useRef({ age: '30', size: '' });
  /** Bytes of all restore copies, from the last unfiltered load; null = unknown. */
  const allCopiesSizeRef = useRef<number | null>(null);
  const [pendingCleanup, setPendingCleanup] = useState<{
    age: string;
    size: string;
    /** Bytes the size cap would cut from, when it cuts at all. */
    over: number | null;
  } | null>(null);

  // -- Data fetching --------------------------------------------------------

  /** #57: the newest load; an older one that answers later is dropped. */
  const loadSeqRef = useRef(0);
  const loadItems = useCallback(
    async (targetPage = 0): Promise<void> => {
      const seq = ++loadSeqRef.current;
      // The full-page spinner is for the first load only; paging keeps the
      // table on screen until the next page arrives.
      if (!loadedOnce.current) setLoading(true);
      setError(null);
      try {
        let pageToShow = targetPage;
        // The service refuses a longer `q` (400) — never send one.
        const q = queryRef.current.slice(0, UNDO_SEARCH_MAX_LENGTH);
        const jobId = ownerRef.current;
        let result = await api.fetchUndoPage({
          limit: PAGE_SIZE,
          offset: pageToShow * PAGE_SIZE,
          q,
          jobId,
        });
        if (seq !== loadSeqRef.current) return;
        // A restore can empty the last page: show the one before it.
        if (result.items.length === 0 && result.total > 0 && pageToShow > 0) {
          pageToShow = Math.max(0, Math.ceil(result.total / PAGE_SIZE) - 1);
          result = await api.fetchUndoPage({
            limit: PAGE_SIZE,
            offset: pageToShow * PAGE_SIZE,
            q,
            jobId,
          });
          if (seq !== loadSeqRef.current) return;
        }
        setItems(result.items);
        setTotal(result.total);
        setTotalSize(result.totalSize);
        // #42: the size of ALL copies — the shown total follows the search.
        if (q === '' && jobId === '') allCopiesSizeRef.current = result.totalSize;
        setPage(pageToShow);
        loadedOnce.current = true;
        // #57: a restore changes the owners' counts; the list is optional.
        api.fetchUndoOwners().then(
          (list) => {
            if (seq === loadSeqRef.current) setOwners(list);
          },
          () => undefined,
        );
      } catch {
        if (seq === loadSeqRef.current) setError(t('common.serviceUnavailable'));
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [api, t],
  );

  const goToPage = useCallback(
    (next: number) => {
      // A selection covers the visible page only (#81): rows of another page
      // are not on screen to confirm what a batch restore would touch.
      setSelected(new Set());
      void loadItems(next);
    },
    [loadItems],
  );

  const loadCleanupSettings = useCallback(async () => {
    try {
      const settings = await api.fetchSettings();
      const age = settings[UNDO_AGE_LIMIT_KEY] || '30';
      // The size cap's own key: the old page's `undoSizeLimitMb` was never
      // applied and is not shown as if it were.
      const size = settings[UNDO_SIZE_LIMIT_KEY] ?? '';
      setAgeLimitDays(age);
      setSizeLimitMb(size);
      savedCleanupRef.current = { age, size };
      setCleanupLoad('loaded');
    } catch {
      setCleanupLoad('failed');
    }
  }, [api]);

  useEffect(() => {
    void loadItems();
    void loadCleanupSettings();
  }, [loadItems, loadCleanupSettings]);

  // #57: the service filters; a new search starts on the first page.
  useEffect(() => {
    const q = search.trim();
    if (q === queryRef.current) return undefined;
    const timer = setTimeout(() => {
      queryRef.current = q;
      setActiveQuery(q);
      setSelected(new Set());
      void loadItems(0);
    }, SEARCH_DEBOUNCE_MS);
    return (): void => clearTimeout(timer);
  }, [search, loadItems]);

  // #57: a new owner starts on the first page, like a new search.
  const handleOwnerChange = useCallback(
    (next: string) => {
      setOwnerFilter(next);
      ownerRef.current = next;
      setSelected(new Set());
      void loadItems(0);
    },
    [loadItems],
  );

  // -- Handlers -------------------------------------------------------------

  const handleToggleSelect = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  // The header checkbox acts on the visible page — `items` IS that page.
  const handleSelectAll = useCallback(() => {
    setSelected((prev) => {
      if (items.length > 0 && items.every((item) => prev.has(item.id))) return new Set();
      return new Set(items.map((item) => item.id));
    });
  }, [items]);

  const handleRestoreItem = useCallback(
    async (id: string) => {
      setRestoring(true);
      setStatusMessage(null);
      const item = items.find((i) => i.id === id);
      try {
        await api.restoreUndoItem(id);
        setStatusMessage({
          // #55: the file is back in the job's destination, for now.
          text:
            item?.reversedByNextRun === true
              ? t('undo.restoreSuccessInDest', { path: item.originalPath })
              : t('undo.restoreSuccess'),
          isError: false,
        });
        setSelected((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        await loadItems(page);
      } catch (err) {
        const reason =
          err instanceof ServiceApiError ? restoreReason(err.code, err.status) : 'other';
        setStatusMessage({ text: t(RESTORE_ERROR_KEYS[reason]), isError: true });
        // A 410 already removed the row on the service side; show the list
        // as it is now.
        await loadItems(page);
      } finally {
        setRestoring(false);
      }
    },
    [api, items, loadItems, page, t],
  );

  // #56: an overwrite entry replaces the file now on disk with no undo of
  // its own — ask, as the batch does. #55: so does an entry whose job takes
  // the restore back on its next run.
  const requestRestore = useCallback(
    (id: string) => {
      const item = items.find((i) => i.id === id);
      if (item && (item.action === 'overwrite' || item.reversedByNextRun === true)) {
        setPendingSingle(item);
        return;
      }
      void handleRestoreItem(id);
    },
    [handleRestoreItem, items],
  );

  // #81: a batch restore asks first. The selection is the visible page, and
  // every "overwrite" entry replaces the file now on disk with the older
  // copy — a replacement that itself gets no undo entry.
  const handleRestoreSelected = useCallback(() => {
    if (selected.size === 0) return;
    // APP-28: newest first. The service orders the batch itself as well
    // (by run start), so this order is only what the window asks for.
    const byId = new Map(items.map((item) => [item.id, item]));
    const ids = Array.from(selected).sort(
      (a, b) => (byId.get(b)?.expiresAt ?? 0) - (byId.get(a)?.expiresAt ?? 0),
    );
    const overwrites = ids.filter((id) => byId.get(id)?.action === 'overwrite').length;
    const reversed = ids.filter((id) => byId.get(id)?.reversedByNextRun === true).length;
    setPendingBatch({ ids, overwrites, reversed });
  }, [items, selected]);

  // FUNC-S-55: resilient batch restore — every entry is attempted, the real
  // counts are reported, the succeeded ids are cleared and the list is
  // ALWAYS reloaded. #81: one request for the whole selection (one per entry
  // ran into the 100/min limit), with the reasons of the failures.
  const runBatchRestore = useCallback(
    async (ids: string[]) => {
      setPendingBatch(null);
      setRestoring(true);
      setStatusMessage(null);
      try {
        let results: Array<{ id: string; ok: boolean; code?: string }>;
        try {
          results = await api.restoreUndoItems(ids);
        } catch (err) {
          const reason =
            err instanceof ServiceApiError ? restoreReason(err.code, err.status) : 'other';
          setStatusMessage({ text: t(RESTORE_ERROR_KEYS[reason]), isError: true });
          await loadItems(page);
          return;
        }
        const succeededIds = results.filter((r) => r.ok).map((r) => r.id);
        const failures = results.filter((r) => !r.ok);
        if (failures.length === 0) {
          setStatusMessage({
            text: t('undo.batchRestoreSuccess', { count: succeededIds.length }),
            isError: false,
          });
        } else {
          const counts = new Map<RestoreReason, number>();
          for (const f of failures) {
            const reason = restoreReason(f.code);
            counts.set(reason, (counts.get(reason) ?? 0) + 1);
          }
          const breakdown = Array.from(counts, ([reason, n]) =>
            t('undo.reasonCount', { count: n, reason: t(RESTORE_REASON_KEYS[reason]) }),
          ).join(', ');
          setStatusMessage({
            text: `${t('undo.partialRestoreResult', {
              restored: succeededIds.length,
              failed: failures.length,
            })} ${breakdown}`,
            isError: true,
          });
        }
        // Drop only the ids that actually restored; keep failures selected so
        // the user can see/retry them after the reload.
        setSelected((prev) => {
          const next = new Set(prev);
          for (const id of succeededIds) next.delete(id);
          return next;
        });
        await loadItems(page);
      } finally {
        setRestoring(false);
      }
    },
    [api, loadItems, page, t],
  );

  const saveCleanup = useCallback(
    async (age: string, size: string) => {
      setPendingCleanup(null);
      setSavingCleanup(true);
      try {
        await api.updateSettings({ [UNDO_AGE_LIMIT_KEY]: age, [UNDO_SIZE_LIMIT_KEY]: size });
        savedCleanupRef.current = { age, size };
        setStatusMessage({ text: t('undo.cleanupSaved'), isError: false });
        // The service removes what no longer fits right away; show the result.
        void loadItems(page);
      } catch {
        setStatusMessage({ text: t('undo.cleanupSaveError'), isError: true });
      } finally {
        setSavingCleanup(false);
      }
    },
    [api, loadItems, page, t],
  );

  const handleSaveCleanup = useCallback(() => {
    if (cleanupLoad !== 'loaded') return;
    const age = ageLimitDays.trim();
    const size = sizeLimitMb.trim();
    const whole = (v: string, max: number): boolean =>
      /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= max;
    if (!whole(age, 365) || (size !== '' && !whole(size, 102400))) {
      setStatusMessage({ text: t('undo.cleanupInvalid'), isError: true });
      return;
    }
    // Review 2026-11-12 #42: a lower limit deletes restore copies at once
    // and for good — asked first. A tighter size cap that still holds all
    // copies deletes nothing and is saved without a question.
    const saved = savedCleanupRef.current;
    const allCopies = allCopiesSizeRef.current;
    const lowersAge = Number(age) < Number(saved.age);
    const lowersSize =
      size !== '' &&
      (saved.size === '' || Number(size) < Number(saved.size)) &&
      !(allCopies !== null && Number(size) * MB >= allCopies);
    if (lowersAge || lowersSize) {
      const cuts = size !== '' && allCopies !== null && Number(size) * MB < allCopies;
      setPendingCleanup({ age, size, over: cuts ? allCopies : null });
      return;
    }
    void saveCleanup(age, size);
  }, [ageLimitDays, sizeLimitMb, cleanupLoad, saveCleanup, t]);

  // -- Derived data ---------------------------------------------------------

  const allSelected = items.length > 0 && items.every((item) => selected.has(item.id));

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // -- Render ---------------------------------------------------------------

  if (loading) {
    return (
      <section className="sv-page sv-page--undo" aria-busy="true" data-testid="page-undo">
        <div aria-live="polite" role="status">
          <p className="sv-loading">
            <span className="sv-spinner" aria-hidden="true" />
            {t('undo.loading')}
          </p>
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="sv-page sv-page--undo" data-testid="page-undo">
        <ErrorState
          message={unavailableMessage(error)}
          onRetry={() => void loadItems(page)}
          retryLabel={t('common.retry')}
        />
      </section>
    );
  }

  return (
    <section className="sv-page sv-page--undo" aria-labelledby="undo-title" data-testid="page-undo">
      {/* Page header */}
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title" id="undo-title">
            {t('undo.title')}
          </h2>
          <p className="sv-page__subtitle" data-testid="undo-total-size">
            {t('undo.totalSize', { size: formatBytes(totalSize), entries: total })}
          </p>
        </div>

        {/* Batch restore action */}
        {total > 0 && (
          <div className="sv-btn-group">
            <span
              className="sv-text-muted"
              data-testid="undo-selected-count"
              style={{ fontSize: 'var(--sv-font-size-sm)' }}
            >
              {t('undo.selectedCount', { count: selected.size })}
            </span>
            <button
              type="button"
              className="sv-btn sv-btn--primary"
              onClick={handleRestoreSelected}
              disabled={selected.size === 0 || restoring}
              aria-label={t('undo.restoreSelected')}
              aria-busy={restoring}
            >
              {restoring ? (
                <>
                  <span className="sv-spinner" aria-hidden="true" />
                  {t('common.loading')}
                </>
              ) : (
                t('undo.restoreSelected')
              )}
            </button>
          </div>
        )}
      </div>

      {pendingCleanup !== null && (
        <ConfirmDialog
          title={t('undo.confirmCleanupTitle')}
          message={[
            t('undo.confirmCleanupMessage'),
            pendingCleanup.over !== null
              ? t('undo.confirmCleanupSize', {
                  current: formatBytes(pendingCleanup.over),
                  limit: formatBytes(Number(pendingCleanup.size) * MB),
                })
              : '',
          ]
            .filter((part) => part !== '')
            .join(' ')}
          confirmLabel={t('undo.confirmCleanupOk')}
          cancelLabel={t('common.cancel')}
          variant="danger"
          onConfirm={() => void saveCleanup(pendingCleanup.age, pendingCleanup.size)}
          onCancel={() => setPendingCleanup(null)}
        />
      )}

      {pendingBatch !== null && (
        <ConfirmDialog
          title={t('undo.confirmBatchTitle')}
          message={[
            t('undo.confirmBatchMessage', { count: pendingBatch.ids.length }),
            pendingBatch.overwrites > 0
              ? t('undo.confirmBatchOverwrites', { count: pendingBatch.overwrites })
              : '',
            pendingBatch.reversed > 0
              ? t('undo.confirmBatchReversed', { count: pendingBatch.reversed })
              : '',
          ]
            .filter((part) => part !== '')
            .join(' ')}
          confirmLabel={t('undo.restoreSelected')}
          cancelLabel={t('common.cancel')}
          onConfirm={() => void runBatchRestore(pendingBatch.ids)}
          onCancel={() => setPendingBatch(null)}
        />
      )}

      {pendingSingle !== null && (
        <ConfirmDialog
          title={
            pendingSingle.action === 'overwrite'
              ? t('undo.confirmSingleOverwriteTitle')
              : t('undo.confirmSingleTitle')
          }
          message={[
            pendingSingle.action === 'overwrite'
              ? t('undo.confirmSingleOverwriteMessage', {
                  name: fileName(pendingSingle.originalPath),
                  path: pendingSingle.originalPath,
                })
              : '',
            pendingSingle.reversedByNextRun === true
              ? t('undo.confirmReversedByJob', {
                  job: pendingSingle.ownerName ?? '—',
                  path: pendingSingle.originalPath,
                })
              : '',
          ]
            .filter((part) => part !== '')
            .join(' ')}
          confirmLabel={
            pendingSingle.action === 'overwrite' ? t('undo.confirmReplace') : t('undo.restore')
          }
          cancelLabel={t('common.cancel')}
          onConfirm={() => {
            const id = pendingSingle.id;
            setPendingSingle(null);
            void handleRestoreItem(id);
          }}
          onCancel={() => setPendingSingle(null)}
        />
      )}

      {/* #57: which job wrote it — the service filters. */}
      {(owners.length > 0 || ownerFilter !== '') && (
        <div className="sv-form-group" style={{ maxWidth: 420 }}>
          <label htmlFor="undo-owner" className="sv-label">
            {t('undo.ownerFilter')}
          </label>
          <select
            id="undo-owner"
            className="sv-input"
            value={ownerFilter}
            onChange={(e) => handleOwnerChange(e.target.value)}
          >
            <option value="">{t('undo.ownerAll')}</option>
            {owners.map((o) => (
              <option key={o.id} value={o.id}>
                {t('undo.ownerOption', { name: o.name, n: o.count })}
              </option>
            ))}
            {ownerFilter !== '' && !owners.some((o) => o.id === ownerFilter) && (
              <option value={ownerFilter}>{t('undo.ownerGone')}</option>
            )}
          </select>
        </div>
      )}

      {/* #57: find one file among thousands — the service filters. */}
      {(total > 0 || search.trim() !== '' || ownerFilter !== '') && (
        <div className="sv-form-group" style={{ maxWidth: 420 }}>
          <label htmlFor="undo-search" className="sv-label">
            {t('undo.search')}
          </label>
          <input
            id="undo-search"
            type="search"
            className="sv-input"
            value={search}
            placeholder={t('undo.searchPlaceholder')}
            maxLength={UNDO_SEARCH_MAX_LENGTH}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      )}

      {/* Status message */}
      {statusMessage !== null && (
        <div
          role="status"
          aria-live="polite"
          className={`sv-status-message ${statusMessage.isError ? 'sv-status-message--error' : 'sv-status-message--success'}`}
          data-testid="undo-status"
          style={{ marginBottom: 'var(--sv-space-4)' }}
        >
          {statusMessage.text}
        </div>
      )}

      {/* Undo items table */}
      {total === 0 && activeQuery !== '' ? (
        <p className="sv-help-text" role="status" data-testid="undo-no-match">
          {t('undo.noMatch', { q: activeQuery })}
        </p>
      ) : total === 0 && ownerFilter !== '' ? (
        <p className="sv-help-text" role="status" data-testid="undo-no-match">
          {t('undo.noMatchOwner')}
        </p>
      ) : total === 0 ? (
        <EmptyState
          icon={'↶'}
          title={t('emptyStates.noUndoTitle')}
          description={t('emptyStates.noUndoDescription')}
        />
      ) : (
        <div className="sv-section-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="sv-table-wrapper">
            <table className="sv-table" role="table" aria-label={t('undo.title')}>
              <thead>
                <tr>
                  <th className="sv-table__th" scope="col" style={{ width: '40px' }}>
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={handleSelectAll}
                      aria-label={t('undo.selectAll')}
                    />
                  </th>
                  <th className="sv-table__th" scope="col">
                    {t('undo.fileName')}
                  </th>
                  <th className="sv-table__th" scope="col">
                    {t('undo.originalPath')}
                  </th>
                  <th className="sv-table__th" scope="col">
                    {t('undo.changedAt')}
                  </th>
                  <th className="sv-table__th" scope="col">
                    {t('undo.owner')}
                  </th>
                  {/* FUNC-S-53: the bound field is `expiresAt` (cleanup date),
                      so the header is now honestly labelled "Expires" rather
                      than "Backup Time". */}
                  <th className="sv-table__th" scope="col">
                    {t('undo.expiresAt')}
                  </th>
                  <th className="sv-table__th" scope="col">
                    {t('undo.size')}
                  </th>
                  <th className="sv-table__th" scope="col">
                    {t('undo.action')}
                  </th>
                  <th className="sv-table__th sv-table__td--actions" scope="col">
                    {t('undo.actions')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <UndoRow
                    key={item.id}
                    item={item}
                    isSelected={selected.has(item.id)}
                    restoring={restoring}
                    onToggleSelect={handleToggleSelect}
                    onRestore={requestRestore}
                    t={t}
                  />
                ))}
              </tbody>
            </table>
          </div>

          {/* Pagination (UI-01) — mirrors the LogsPage pattern */}
          <nav
            className="sv-pagination"
            aria-label={t('logs.page', { current: page + 1, total: totalPages })}
            style={{ borderTop: '1px solid var(--sv-border-subtle)' }}
          >
            <button
              type="button"
              className="sv-btn sv-btn--secondary sv-btn--sm"
              disabled={page === 0}
              onClick={() => goToPage(Math.max(0, page - 1))}
              aria-label={t('logs.previous')}
            >
              {t('logs.previous')}
            </button>
            <span className="sv-pagination__info" aria-current="page">
              {t('logs.page', { current: page + 1, total: totalPages })}
            </span>
            <button
              type="button"
              className="sv-btn sv-btn--secondary sv-btn--sm"
              disabled={page >= totalPages - 1}
              onClick={() => goToPage(Math.min(totalPages - 1, page + 1))}
              aria-label={t('logs.next')}
            >
              {t('logs.next')}
            </button>
          </nav>
        </div>
      )}

      {/* Auto-cleanup settings */}
      <div className="sv-section-card" data-testid="undo-cleanup">
        <div className="sv-section-card__header">
          <h3 className="sv-section-card__title">{t('undo.cleanupTitle')}</h3>
        </div>

        <div className="sv-form-row" style={{ flexWrap: 'wrap' }}>
          <div className="sv-form-group sv-form-group--grow">
            <label htmlFor="undo-age-limit" className="sv-label">
              {t('undo.ageLimitDays')}
            </label>
            <input
              id="undo-age-limit"
              type="number"
              className="sv-input sv-input--narrow"
              min={1}
              max={365}
              value={ageLimitDays}
              disabled={cleanupLoad !== 'loaded'}
              onChange={(e) => setAgeLimitDays(e.target.value)}
              aria-label={t('undo.ageLimitDays')}
            />
          </div>

          <div className="sv-form-group sv-form-group--grow">
            <label htmlFor="undo-size-limit" className="sv-label">
              {t('undo.sizeLimitMb')}
            </label>
            <input
              id="undo-size-limit"
              type="number"
              className="sv-input sv-input--narrow"
              min={1}
              max={102400}
              value={sizeLimitMb}
              disabled={cleanupLoad !== 'loaded'}
              placeholder={t('undo.sizeUnlimited')}
              onChange={(e) => setSizeLimitMb(e.target.value)}
              aria-label={t('undo.sizeLimitMb')}
            />
          </div>
        </div>

        <p className="sv-help-text">{t('undo.cleanupHint')}</p>

        {cleanupLoad === 'failed' && (
          <p className="sv-status-message sv-status-message--warning" role="alert">
            <span aria-hidden="true">⚠</span> {t('undo.cleanupLoadError')}{' '}
            <button
              type="button"
              className="sv-btn sv-btn--secondary sv-btn--sm"
              onClick={() => {
                setCleanupLoad('loading');
                void loadCleanupSettings();
              }}
            >
              {t('common.retry')}
            </button>
          </p>
        )}

        <div className="sv-btn-group">
          <button
            type="button"
            className="sv-btn sv-btn--secondary"
            onClick={handleSaveCleanup}
            disabled={savingCleanup || cleanupLoad !== 'loaded'}
            aria-busy={savingCleanup}
          >
            {savingCleanup ? (
              <>
                <span className="sv-spinner" aria-hidden="true" />
                {t('common.loading')}
              </>
            ) : (
              t('common.save')
            )}
          </button>
        </div>
      </div>
    </section>
  );
}
