// ---------------------------------------------------------------------------
// SyncVault — "Fehler an den Entwickler schicken" (0.11.2)
// ---------------------------------------------------------------------------
// The user describes the problem, sees every item that leaves the machine
// (the SCRUBBED text main will send), ticks consent and sends. The renderer
// never fetches the internet: main collects, builds and posts the report;
// this dialog names only the kind, the description, the reply address and
// the ids. Since 0.12.1 the report goes to the central MRD report intake
// (mrd-report-1) and its number is the intake's `ref` (`syncvault-N`).
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from './ui/Modal.js';
import {
  PROJECT_KNOWN_ISSUES_URL,
  PROJECT_PRIVACY_URL,
  PROJECT_REPORT_HOST,
} from '../../shared/project-links.js';
import type { ReportInput, ReportItemView, ReportSendResult } from '../../types/preload.js';

export interface ErrorReportDialogProps {
  open: boolean;
  onClose: () => void;
}

const DESCRIPTION_MIN = 10;
const DESCRIPTION_MAX = 5000;
/** The preview follows the typing, not every key. */
const PREVIEW_DELAY_MS = 250;
/** Always sent: the receiver needs version and platform to read a report. */
const ALWAYS_SENT = 'meta';

type FailureReason = Extract<ReportSendResult, { ok: false }>['reason'];
type ReportKind = NonNullable<ReportInput['kind']>;

const FAILURE_KEYS: Record<FailureReason, string> = {
  offline: 'errorReport.errOffline',
  timeout: 'errorReport.errTimeout',
  'rate-limited': 'errorReport.errRateLimited',
  'too-large': 'errorReport.errTooLarge',
  rejected: 'errorReport.errRejected',
  server: 'errorReport.errServer',
  outdated: 'errorReport.errOutdated',
  'not-configured': 'errorReport.errNotConfigured',
};

export function ErrorReportDialog({
  open,
  onClose,
}: ErrorReportDialogProps): React.JSX.Element | null {
  // Mounted per opening: every opening starts empty and collects afresh.
  return open ? <ErrorReportBody onClose={onClose} /> : null;
}

function ErrorReportBody({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { t } = useTranslation();
  const uid = useId();
  const [items, setItems] = useState<ReportItemView[] | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<string | null>(null);
  const [kind, setKind] = useState<ReportKind>('bug');
  const [description, setDescription] = useState('');
  const [contact, setContact] = useState('');
  const [consent, setConsent] = useState(false);
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sent, setSent] = useState<{ id: string | null } | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [failure, setFailure] = useState<FailureReason | null>(null);
  const [failureDetail, setFailureDetail] = useState<string | null>(null);
  const [retryMinutes, setRetryMinutes] = useState(1);
  const [saveState, setSaveState] = useState<'saved' | 'invalid' | 'failed' | null>(null);
  const [copied, setCopied] = useState(false);
  // State updates are async: a second click before the re-render must not
  // send again.
  const busy = useRef(false);
  const copyRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let cancelled = false;
    window.syncvault.report
      .collect()
      .then((collected): void => {
        if (!cancelled) setItems(collected);
      })
      .catch((): void => {
        if (!cancelled) setItems([]);
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  const input = useCallback((): ReportInput => {
    const mail = contact.trim();
    return {
      description,
      ...(mail !== '' ? { contact: mail } : {}),
      includedIds: (items ?? [])
        .filter((i) => i.available && (i.id === ALWAYS_SENT || !excluded.has(i.id)))
        .map((i) => i.id),
      kind,
    };
  }, [contact, description, excluded, items, kind]);

  // Title, cleaned text, context and all other fields exactly as main sends
  // them: main builds the preview from the report itself.
  useEffect(() => {
    if (items === null) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      window.syncvault.report
        .preview(input())
        .then((text): void => {
          if (!cancelled) setPreview(text);
        })
        .catch((): void => {
          if (!cancelled) setPreview(null);
        });
    }, PREVIEW_DELAY_MS);
    return (): void => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [input, items]);

  const ready = items !== null && consent && description.trim().length >= DESCRIPTION_MIN;

  const handleSend = useCallback(async () => {
    if (busy.current || !ready) return;
    busy.current = true;
    setSending(true);
    setFailure(null);
    setFailureDetail(null);
    setSaveState(null);
    try {
      const result = await window.syncvault.report.send(input());
      if (result.ok) setSent({ id: result.id });
      else {
        if (result.reason === 'rate-limited')
          setRetryMinutes(Math.max(1, Math.ceil((result.retryAfterSec ?? 60) / 60)));
        setFailure(result.reason);
        setFailureDetail(result.detail ?? null);
      }
    } catch {
      setFailure('offline');
    } finally {
      busy.current = false;
      setSending(false);
    }
  }, [input, ready]);

  const handleSave = useCallback(async () => {
    if (busy.current || !ready) return;
    busy.current = true;
    setSaving(true);
    setSaveState(null);
    setFailure(null);
    try {
      const result = await window.syncvault.report.save(input());
      if (result.saved) setSaveState('saved');
      else if (result.reason === 'invalid') setSaveState('invalid');
    } catch {
      setSaveState('failed');
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }, [input, ready]);

  const handleCopy = useCallback(async () => {
    if (sent === null || sent.id === null) return;
    try {
      await navigator.clipboard.writeText(sent.id);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }, [sent]);

  // The form that had focus is gone: the success view takes it (M1).
  useEffect(() => {
    if (sent !== null) (copyRef.current ?? closeRef.current)?.focus();
  }, [sent]);

  const toggle = (id: string): void => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const title = t('errorReport.title');
  // A stray backdrop click must not discard what the user typed (I1).
  const touched = description !== '' || contact !== '' || consent;
  // While a send or save runs both buttons stay focusable (a disabled button
  // drops focus to <body>) but do nothing: aria-disabled + the busy guard.
  const pending = sending || saving;

  if (sent !== null) {
    return (
      <Modal open onClose={onClose} title={title}>
        <div className="sv-status-message sv-status-message--success" role="status">
          <span aria-hidden="true">✓ </span>
          {sent.id === null
            ? t('errorReport.successNoId')
            : t('errorReport.success', { id: sent.id })}
        </div>
        {sent.id !== null && <p className="sv-help-text">{t('errorReport.successHint')}</p>}
        <div className="sv-btn-group sv-report-actions">
          {sent.id !== null && (
            <button
              ref={copyRef}
              type="button"
              className="sv-btn sv-btn--secondary"
              onClick={() => void handleCopy()}
            >
              {copied ? t('errorReport.copied') : t('errorReport.copyId')}
            </button>
          )}
          <button ref={closeRef} type="button" className="sv-btn sv-btn--primary" onClick={onClose}>
            {t('errorReport.close')}
          </button>
        </div>
      </Modal>
    );
  }

  const kindName = `${uid}-kind`;
  const descId = `${uid}-description`;
  const descHintId = `${uid}-description-hint`;
  const previewHeadingId = `${uid}-preview-heading`;
  const contactId = `${uid}-contact`;
  const contactHintId = `${uid}-contact-hint`;

  return (
    <Modal open onClose={onClose} title={title} dismissOnOverlay={!touched}>
      <fieldset className="sv-form-group sv-report-kind">
        <legend className="sv-label">{t('errorReport.kind')}</legend>
        {(['bug', 'feedback'] as const).map((k) => (
          <label key={k} className="sv-checkbox-label">
            <input
              type="radio"
              name={kindName}
              value={k}
              checked={kind === k}
              onChange={() => setKind(k)}
            />
            {t(k === 'bug' ? 'errorReport.kindBug' : 'errorReport.kindFeedback')}
          </label>
        ))}
      </fieldset>

      <div className="sv-form-group">
        <label htmlFor={descId} className="sv-label">
          {t('errorReport.describe')} <span aria-hidden="true">*</span>
        </label>
        <textarea
          id={descId}
          className="sv-input sv-textarea"
          required
          maxLength={DESCRIPTION_MAX}
          aria-describedby={descHintId}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        <p id={descHintId} className="sv-help-text">
          {t('errorReport.describeHint')}
        </p>
      </div>

      <div className="sv-form-group">
        <label htmlFor={contactId} className="sv-label">
          {t('errorReport.contact')}
        </label>
        <input
          id={contactId}
          type="email"
          className="sv-input"
          autoComplete="email"
          maxLength={200}
          aria-describedby={contactHintId}
          value={contact}
          onChange={(e) => setContact(e.target.value)}
        />
        <p id={contactHintId} className="sv-help-text">
          {t('errorReport.contactHint')}
        </p>
      </div>

      <h3 className="sv-label sv-report-heading">{t('errorReport.willSend')}</h3>
      {items === null ? (
        <p className="sv-help-text" aria-live="polite">
          {t('errorReport.loading')}
        </p>
      ) : (
        <ul className="sv-report-items">
          {items.map((item) => {
            const itemTitle = t(`errorReport.items.${item.id}`, { defaultValue: item.title });
            const boxId = `${uid}-item-${item.id}`;
            const previewId = `${uid}-preview-${item.id}`;
            const locked = item.id === ALWAYS_SENT;
            const checked = item.available && (locked || !excluded.has(item.id));
            return (
              <li key={item.id} className="sv-report-item">
                <div className="sv-report-item__row">
                  <label htmlFor={boxId} className="sv-checkbox-label">
                    <input
                      id={boxId}
                      type="checkbox"
                      checked={checked}
                      disabled={!item.available || locked}
                      onChange={() => toggle(item.id)}
                    />
                    {itemTitle}
                    {!item.available && (
                      <span className="sv-report-item__note">
                        {' — '}
                        {t('errorReport.unavailable')}:{' '}
                        {t(`errorReport.notes.${item.note ?? 'missing'}`, {
                          defaultValue: item.note ?? '',
                        })}
                      </span>
                    )}
                    {locked && (
                      <span className="sv-report-item__note">
                        {' — '}
                        {t('errorReport.alwaysSent')}
                      </span>
                    )}
                  </label>
                  {item.available && (
                    <button
                      type="button"
                      className="sv-btn sv-btn--ghost sv-btn--sm"
                      aria-expanded={expanded === item.id}
                      aria-controls={previewId}
                      onClick={() => setExpanded(expanded === item.id ? null : item.id)}
                    >
                      {expanded === item.id ? t('errorReport.hide') : t('errorReport.view')}
                      <span className="sv-sr-only">: {itemTitle}</span>
                    </button>
                  )}
                </div>
                {item.available && expanded === item.id && (
                  <div id={previewId}>
                    {item.truncated && <p className="sv-help-text">{t('errorReport.truncated')}</p>}
                    {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable preview must be reachable by keyboard */}
                    <pre className="sv-report-preview" tabIndex={0}>
                      {item.text}
                    </pre>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <h3 id={previewHeadingId} className="sv-label sv-report-heading">
        {t('errorReport.previewTitle')}
      </h3>
      {preview === null ? (
        <p className="sv-help-text">{t('errorReport.previewHint')}</p>
      ) : (
        <pre
          className="sv-report-preview"
          role="region"
          aria-labelledby={previewHeadingId}
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable preview must be reachable by keyboard
          tabIndex={0}
        >
          {preview}
        </pre>
      )}

      <p className="sv-help-text">{t('errorReport.privacyNote')}</p>

      <label className="sv-checkbox-label">
        <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
        {t('errorReport.consent')}
      </label>

      <p className="sv-help-text">
        {t('errorReport.target', { host: PROJECT_REPORT_HOST })} ·{' '}
        <a href={PROJECT_PRIVACY_URL} target="_blank" rel="noopener noreferrer">
          {t('errorReport.privacy')}
          <span aria-hidden="true"> ↗</span>
        </a>{' '}
        ·{' '}
        <a href={PROJECT_KNOWN_ISSUES_URL} target="_blank" rel="noopener noreferrer">
          {t('errorReport.knownIssues')}
          <span aria-hidden="true"> ↗</span>
        </a>
      </p>

      {failure !== null && (
        <div className="sv-status-message sv-status-message--error" role="alert">
          <span aria-hidden="true">✗ </span>
          {t(FAILURE_KEYS[failure], { minutes: retryMinutes })}
          {failureDetail !== null && (
            <>
              <br />
              <span className="sv-report-detail">
                {t('errorReport.serverSays', { detail: failureDetail })}
              </span>
            </>
          )}
        </div>
      )}
      {saveState === 'saved' && (
        <div className="sv-status-message sv-status-message--success" role="status">
          <span aria-hidden="true">✓ </span>
          {t('errorReport.saved')}
        </div>
      )}
      {saveState === 'invalid' && (
        <div className="sv-status-message sv-status-message--error" role="alert">
          <span aria-hidden="true">✗ </span>
          {t('errorReport.errRejected')}
        </div>
      )}
      {saveState === 'failed' && (
        <div className="sv-status-message sv-status-message--error" role="alert">
          <span aria-hidden="true">✗ </span>
          {t('errorReport.saveFailed')}
        </div>
      )}

      <div className="sv-btn-group sv-report-actions">
        <button
          type="button"
          className="sv-btn sv-btn--secondary"
          disabled={!ready}
          aria-disabled={pending}
          onClick={() => void handleSave()}
        >
          {t('errorReport.save')}
        </button>
        <button type="button" className="sv-btn sv-btn--secondary" onClick={onClose}>
          {t('errorReport.cancel')}
        </button>
        <button
          type="button"
          className="sv-btn sv-btn--primary"
          disabled={!ready}
          aria-disabled={pending}
          aria-busy={sending}
          onClick={() => void handleSend()}
        >
          {sending ? t('errorReport.sending') : t('errorReport.send')}
        </button>
      </div>
    </Modal>
  );
}
