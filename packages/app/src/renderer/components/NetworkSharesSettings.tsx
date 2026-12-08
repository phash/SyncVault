// ---------------------------------------------------------------------------
// SyncVault — Netzwerkfreigaben (WP10 10c)
// ---------------------------------------------------------------------------
// A NAS share (`\\server\share`) is registered once with the NAS user and
// password; afterwards any folder below it works in jobs and Sicherungen —
// also in the Windows service, with nobody signed in. User and password are
// mandatory (owner decision 10c: without them Windows would log on to the
// server as this COMPUTER). "Verbindung testen" runs in the service, as the
// account that will run the backups.
//
// The password is typed into a password field, never prefilled, never shown
// and never kept after a successful save. The service never sends it back.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceApi } from '../hooks/useServiceApi.js';
import type { NetworkShareInfo, NetworkShareTestAnswer } from '../hooks/useServiceApi.js';
import {
  isShareTestProblem,
  shareErrorKey,
  shareTestKey,
  shareUsedBy,
} from '../utils/network-shares.js';
import { ConfirmDialog } from './ConfirmDialog.js';

// ---------------------------------------------------------------------------
// The registration form — also used in a dialog from the job builder
// ---------------------------------------------------------------------------

export interface NetworkShareFormProps {
  /** A share root to start with (`\\nas\daten`), e.g. from a typed folder. */
  initialRoot?: string;
  /** Focus the first empty field on mount (a hand-over from elsewhere). */
  focusFirst?: boolean;
  /** Called after the share was registered (the form is cleared then). */
  onSaved: (share: NetworkShareInfo) => void;
}

/** One line of feedback under the form or a row. */
interface Feedback {
  kind: 'ok' | 'problem';
  text: string;
  detail?: string;
}

function FeedbackLine({
  feedback,
  testId,
}: {
  feedback: Feedback;
  testId: string;
}): React.JSX.Element {
  const { t } = useTranslation();
  const problem = feedback.kind === 'problem';
  return (
    <p
      className={`sv-status-message${problem ? ' sv-status-message--error' : ''}`}
      role={problem ? 'alert' : 'status'}
      data-testid={testId}
    >
      {/* Icon AND text: the state never rests on colour alone. */}
      <span aria-hidden="true">{problem ? '⚠ ' : '✓ '}</span>
      {feedback.text}
      {feedback.detail !== undefined && feedback.detail !== '' && (
        <span className="sv-help-text">
          {' '}
          {t('settings.shares.detail', { detail: feedback.detail })}
        </span>
      )}
    </p>
  );
}

export function NetworkShareForm({
  initialRoot = '',
  focusFirst = false,
  onSaved,
}: NetworkShareFormProps): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const id = useId();
  const [root, setRoot] = useState(initialRoot);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const rootRef = useRef<HTMLInputElement>(null);
  const userRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!focusFirst) return;
    (initialRoot === '' ? rootRef : userRef).current?.focus();
  }, [focusFirst, initialRoot]);

  /** The values, or null (and a message) when one is missing. */
  const values = (): { uncRoot: string; username: string; password: string } | null => {
    const uncRoot = root.trim();
    const user = username.trim();
    if (uncRoot === '') {
      setFeedback({ kind: 'problem', text: t('settings.shares.error.invalidRoot') });
      return null;
    }
    if (user === '' || password === '') {
      setFeedback({ kind: 'problem', text: t('settings.shares.error.credentialsRequired') });
      return null;
    }
    return { uncRoot, username: user, password };
  };

  const refusal = (err: unknown, fallback: string): Feedback => {
    const { key, max } = shareErrorKey(err, fallback);
    return { kind: 'problem', text: max === undefined ? t(key) : t(key, { max }) };
  };

  const handleTest = async (): Promise<void> => {
    const v = values();
    if (v === null) return;
    setBusy('test');
    setFeedback(null);
    try {
      const answer: NetworkShareTestAnswer = await api.testUnsavedNetworkShare(v);
      setFeedback({
        kind: isShareTestProblem(answer.result) ? 'problem' : 'ok',
        text: t(shareTestKey(answer.result, answer.detail)),
        ...(answer.detail === undefined || answer.result === 'ok' ? {} : { detail: answer.detail }),
      });
    } catch (err) {
      setFeedback(refusal(err, 'settings.shares.error.test'));
    } finally {
      setBusy(null);
    }
  };

  const handleSave = async (event?: React.SyntheticEvent): Promise<void> => {
    event?.preventDefault();
    const v = values();
    if (v === null) return;
    setBusy('save');
    setFeedback(null);
    try {
      const share = await api.createNetworkShare(v);
      // Never kept: the next share starts from empty fields.
      setRoot('');
      setUsername('');
      setPassword('');
      onSaved(share);
    } catch (err) {
      setFeedback(refusal(err, 'settings.shares.error.save'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <form className="sv-network-share-form" onSubmit={(e) => void handleSave(e)} noValidate>
      <div className="sv-form-group">
        <label htmlFor={`${id}-root`} className="sv-label">
          {t('settings.shares.rootLabel')}
        </label>
        <input
          ref={rootRef}
          id={`${id}-root`}
          className="sv-input"
          type="text"
          value={root}
          onChange={(e) => setRoot(e.target.value)}
          placeholder="\\nas\daten"
          spellCheck={false}
          autoComplete="off"
          aria-describedby={`${id}-root-hint`}
          data-testid="share-form-root"
        />
        <p id={`${id}-root-hint`} className="sv-help-text">
          {t('settings.shares.rootHint')}
        </p>
      </div>
      <div className="sv-form-group">
        <label htmlFor={`${id}-user`} className="sv-label">
          {t('settings.shares.userLabel')}
        </label>
        <input
          ref={userRef}
          id={`${id}-user`}
          className="sv-input"
          type="text"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          spellCheck={false}
          autoComplete="off"
          aria-describedby={`${id}-user-hint`}
          data-testid="share-form-user"
        />
        <p id={`${id}-user-hint`} className="sv-help-text">
          {t('settings.shares.userHint')}
        </p>
      </div>
      <div className="sv-form-group">
        <label htmlFor={`${id}-password`} className="sv-label">
          {t('settings.shares.passwordLabel')}
        </label>
        <input
          id={`${id}-password`}
          className="sv-input"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
          data-testid="share-form-password"
        />
      </div>

      {feedback !== null && <FeedbackLine feedback={feedback} testId="share-form-result" />}

      <div className="sv-network-share-form__actions">
        <button
          type="button"
          className="sv-btn sv-btn--secondary"
          onClick={() => void handleTest()}
          disabled={busy !== null}
          aria-busy={busy === 'test'}
          data-testid="share-form-test"
        >
          {busy === 'test' ? t('settings.shares.testing') : t('settings.shares.test')}
        </button>
        <button
          type="submit"
          className="sv-btn sv-btn--primary"
          disabled={busy !== null}
          aria-busy={busy === 'save'}
          data-testid="share-form-save"
        >
          {busy === 'save' ? t('settings.shares.adding') : t('settings.shares.add')}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// One registered share
// ---------------------------------------------------------------------------

interface ShareRowProps {
  share: NetworkShareInfo;
  busy: boolean;
  onRemove: (share: NetworkShareInfo) => void;
  onUpdated: (share: NetworkShareInfo) => void;
  /** A refusal of this row's removal, shown in the row. */
  removeError: string | null;
}

function ShareRow({
  share,
  busy,
  onRemove,
  onUpdated,
  removeError,
}: ShareRowProps): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const id = useId();
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [editing, setEditing] = useState(false);
  const [username, setUsername] = useState(share.username ?? '');
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) passwordRef.current?.focus();
  }, [editing]);

  const handleTest = async (): Promise<void> => {
    setTesting(true);
    setFeedback(null);
    try {
      const answer = await api.testNetworkShare(share.id);
      setFeedback({
        kind: isShareTestProblem(answer.result) ? 'problem' : 'ok',
        text: t(shareTestKey(answer.result, answer.detail)),
        ...(answer.detail === undefined || answer.result === 'ok' ? {} : { detail: answer.detail }),
      });
    } catch (err) {
      const { key } = shareErrorKey(err, 'settings.shares.error.test');
      setFeedback({ kind: 'problem', text: t(key) });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    if (username.trim() === '' || password === '') {
      setFeedback({ kind: 'problem', text: t('settings.shares.error.credentialsRequired') });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const updated = await api.updateNetworkShare(share.id, {
        username: username.trim(),
        password,
      });
      setPassword('');
      setEditing(false);
      setFeedback({ kind: 'ok', text: t('settings.shares.saved', { root: share.uncRoot }) });
      onUpdated(updated);
    } catch (err) {
      const { key } = shareErrorKey(err, 'settings.shares.error.save');
      setFeedback({ kind: 'problem', text: t(key) });
    } finally {
      setSaving(false);
    }
  };

  const cancelEdit = (): void => {
    setEditing(false);
    setPassword('');
    setUsername(share.username ?? '');
  };

  return (
    <li className="sv-network-shares__item" data-testid="network-share-row">
      <div className="sv-network-shares__head">
        <span className="sv-allowed-roots__path">{share.uncRoot}</span>
        {share.username !== null && (
          <span className="sv-help-text">
            {t('settings.shares.userColumn', { user: share.username })}
          </span>
        )}
        <span className="sv-network-shares__status" data-testid="network-share-status">
          {share.hasPassword ? (
            feedback === null ? (
              t('settings.shares.status.untested')
            ) : null
          ) : (
            <>
              <span aria-hidden="true">⚠ </span>
              {t('settings.shares.status.needsPassword')}
            </>
          )}
        </span>
      </div>

      {feedback !== null && <FeedbackLine feedback={feedback} testId="network-share-result" />}
      {removeError !== null && (
        <p className="sv-status-message sv-status-message--error" role="alert">
          <span aria-hidden="true">⚠ </span>
          {removeError}
        </p>
      )}

      {editing ? (
        <form className="sv-network-share-form" onSubmit={(e) => void handleSave(e)} noValidate>
          <div className="sv-form-group">
            <label htmlFor={`${id}-user`} className="sv-label">
              {t('settings.shares.userLabel')}
            </label>
            <input
              id={`${id}-user`}
              className="sv-input"
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              spellCheck={false}
              autoComplete="off"
              aria-describedby={`${id}-user-hint`}
            />
            <p id={`${id}-user-hint`} className="sv-help-text">
              {t('settings.shares.userHint')}
            </p>
          </div>
          <div className="sv-form-group">
            <label htmlFor={`${id}-password`} className="sv-label">
              {t('settings.shares.newPasswordLabel')}
            </label>
            <input
              ref={passwordRef}
              id={`${id}-password`}
              className="sv-input"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
            />
          </div>
          <div className="sv-network-share-form__actions">
            <button type="button" className="sv-btn sv-btn--secondary" onClick={cancelEdit}>
              {t('settings.shares.cancel')}
            </button>
            <button
              type="submit"
              className="sv-btn sv-btn--primary"
              disabled={saving}
              aria-busy={saving}
            >
              {saving ? t('settings.shares.saving') : t('settings.shares.save')}
            </button>
          </div>
        </form>
      ) : (
        <div className="sv-network-share-form__actions">
          <button
            type="button"
            className="sv-btn sv-btn--secondary sv-btn--sm"
            onClick={() => void handleTest()}
            disabled={testing || busy}
            aria-busy={testing}
            aria-label={t('settings.shares.testAria', { root: share.uncRoot })}
          >
            {testing ? t('settings.shares.testing') : t('settings.shares.test')}
          </button>
          <button
            type="button"
            className="sv-btn sv-btn--secondary sv-btn--sm"
            onClick={() => setEditing(true)}
            disabled={busy}
            aria-label={t('settings.shares.editAria', { root: share.uncRoot })}
          >
            {t('settings.shares.edit')}
          </button>
          <button
            type="button"
            className="sv-btn sv-btn--ghost sv-btn--sm"
            onClick={() => onRemove(share)}
            disabled={busy}
            aria-label={t('settings.shares.removeAria', { root: share.uncRoot })}
          >
            {t('settings.shares.remove')}
          </button>
        </div>
      )}
    </li>
  );
}

// ---------------------------------------------------------------------------
// The section
// ---------------------------------------------------------------------------

export interface NetworkSharesSettingsProps {
  /** A share root handed over (a picked or typed network folder): prefilled. */
  prefillRoot?: string | null;
  /** A share was added or removed — the allowlist changed with it. */
  onChanged?: () => void;
}

export function NetworkSharesSettings({
  prefillRoot = null,
  onChanged,
}: NetworkSharesSettingsProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const api = useServiceApi();
  const [shares, setShares] = useState<NetworkShareInfo[]>([]);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<NetworkShareInfo | null>(null);
  const [removeError, setRemoveError] = useState<{ id: string; message: string } | null>(null);
  const [removing, setRemoving] = useState(false);
  const sectionRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const answer = await api.fetchNetworkShares();
      setShares(answer.shares);
      setSupported(answer.supported);
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (prefillRoot !== null && prefillRoot !== '') {
      sectionRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [prefillRoot]);

  const handleSaved = (share: NetworkShareInfo): void => {
    setShares((current) => [...current, share]);
    setNotice(t('settings.shares.added', { root: share.uncRoot }));
    onChanged?.();
  };

  const handleUpdated = (share: NetworkShareInfo): void => {
    setShares((current) => current.map((s) => (s.id === share.id ? share : s)));
  };

  const confirmRemoval = async (): Promise<void> => {
    const target = pendingRemoval;
    setPendingRemoval(null);
    if (target === null) return;
    setRemoving(true);
    setRemoveError(null);
    setNotice(null);
    try {
      await api.deleteNetworkShare(target.id);
      setShares((current) => current.filter((s) => s.id !== target.id));
      onChanged?.();
    } catch (err) {
      const names = shareUsedBy(err);
      setRemoveError({
        id: target.id,
        message:
          names === null
            ? t(shareErrorKey(err, 'settings.shares.error.remove').key)
            : t('settings.shares.inUse', { root: target.uncRoot, names: names.join(', ') }),
      });
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="sv-section-card" data-testid="network-shares" ref={sectionRef}>
      <h3 className="sv-section-card__title">{t('settings.shares.title')}</h3>

      {loadError ? (
        <p className="sv-status-message sv-status-message--error" role="alert">
          {t('settings.shares.error.load')}{' '}
          <button
            type="button"
            className="sv-btn sv-btn--secondary sv-btn--sm"
            onClick={() => void load()}
          >
            {t('common.retry')}
          </button>
        </p>
      ) : supported === null ? null : !supported ? (
        <p className="sv-help-text" data-testid="network-shares-platform-note">
          {t('settings.shares.platformNote')}
        </p>
      ) : (
        <>
          <p className="sv-help-text">{t('settings.shares.intro')}</p>

          {notice !== null && (
            <p className="sv-status-message" role="status" data-testid="network-shares-notice">
              <span aria-hidden="true">✓ </span>
              {notice}
            </p>
          )}

          {shares.length === 0 ? (
            <p className="sv-help-text" data-testid="network-shares-empty">
              {t('settings.shares.empty')}
            </p>
          ) : (
            <ul className="sv-network-shares" aria-label={t('settings.shares.listLabel')}>
              {shares.map((share) => (
                <ShareRow
                  key={share.id}
                  share={share}
                  busy={removing}
                  onRemove={(s) => {
                    setRemoveError(null);
                    setPendingRemoval(s);
                  }}
                  onUpdated={handleUpdated}
                  removeError={removeError?.id === share.id ? removeError.message : null}
                />
              ))}
            </ul>
          )}

          <h4 className="sv-network-shares__form-title">{t('settings.shares.formTitle')}</h4>
          <NetworkShareForm
            // A new hand-over starts a fresh form with that root.
            key={prefillRoot ?? ''}
            initialRoot={prefillRoot ?? ''}
            focusFirst={prefillRoot !== null && prefillRoot !== ''}
            onSaved={handleSaved}
          />
        </>
      )}

      {pendingRemoval !== null && (
        <ConfirmDialog
          title={t('settings.shares.removeTitle')}
          message={t('settings.shares.removeMessage', { root: pendingRemoval.uncRoot })}
          confirmLabel={t('settings.shares.remove')}
          cancelLabel={t('settings.shares.cancel')}
          variant="danger"
          onConfirm={() => void confirmRemoval()}
          onCancel={() => setPendingRemoval(null)}
        />
      )}
    </div>
  );
}
