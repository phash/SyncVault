// ---------------------------------------------------------------------------
// SyncVault — AI Job Assistant Chat Panel (Premium)
// ---------------------------------------------------------------------------
// Floating Q&A panel that helps users plan backup jobs via AI conversation.
// The panel does NOT create jobs automatically — it answers questions about
// SyncVault features, suggests job shapes, and leaves final creation to the
// user in the job editor. A future "auto-create" flow (Claude tool-use
// structured output → POST /jobs with user confirmation) is tracked as a
// follow-up to the v0.4.2 audit (finding B3).
//
// Requires a valid license key + either cloud (Anthropic) or local (Ollama)
// backend configured in settings.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceApi } from '../../hooks/useServiceApi.js';
import { scrollBehavior } from '../../utils/reduced-motion.js';
import { aiChatErrorKey } from '../../utils/api-error-key.js';
import { ServiceApiError } from '../../hooks/useServiceApi.js';
import { useDialogFocus } from '../ui/useDialogFocus.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

type PanelState = 'loading' | 'not-configured' | 'unlicensed' | 'no-model' | 'ready' | 'error';
type AiBackend = 'ollama' | 'anthropic' | 'openai' | 'mistral' | 'gemini' | 'custom';

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface AiJobChatPanelProps {
  onClose: () => void;
}

/** APP-13: pull progress poll interval (global API limit is 100/min). */
const PULL_POLL_INTERVAL_MS = 2_000;

export function AiJobChatPanel({ onClose }: AiJobChatPanelProps): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();

  const [panelState, setPanelState] = useState<PanelState>('loading');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [licenseKey, setLicenseKey] = useState('');
  const [licenseError, setLicenseError] = useState('');
  const [modelPath, setModelPath] = useState('');
  const [modelError, setModelError] = useState('');
  const [backend, setBackend] = useState<AiBackend>('ollama');
  const [ollamaModel, setOllamaModel] = useState('phi3:mini');
  const [setupPulling, setSetupPulling] = useState(false);
  const [setupPullDone, setSetupPullDone] = useState(false);
  const [setupPullError, setSetupPullError] = useState('');
  /** #54: without a running Ollama a model download cannot work. */
  const [ollamaRunning, setOllamaRunning] = useState(false);
  /** #177: Ollama runs, but the configured model is not installed. */
  const [ollamaModelMissing, setOllamaModelMissing] = useState(false);
  const pullTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  // #172: aria-modal is true — Tab stays inside, Escape closes, and focus
  // goes back to the opener when the panel unmounts.
  useDialogFocus(panelRef, { active: true, onEscape: onClose });
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // ── Check AI feature status on mount ────────────────────────────────

  const checkStatus = useCallback(async () => {
    try {
      const ollamaStatus = await api.fetchOllamaStatus().catch(() => null);
      const resolvedBackend: AiBackend = ollamaStatus?.backend ?? 'ollama';
      setBackend(resolvedBackend);
      setOllamaRunning(ollamaStatus?.running === true);
      setOllamaModelMissing(
        ollamaStatus?.running === true && ollamaStatus.modelInstalled === false,
      );
      if (ollamaStatus?.ollamaModel) setOllamaModel(ollamaStatus.ollamaModel);

      // Not configured: no backend properly set up yet
      if (!ollamaStatus?.configured) {
        setPanelState('not-configured');
        return;
      }

      if (resolvedBackend === 'ollama') {
        setPanelState(ollamaStatus.running ? 'ready' : 'error');
        return;
      }
      if (resolvedBackend === 'anthropic') {
        setPanelState(ollamaStatus.anthropicKeySet ? 'ready' : 'not-configured');
        return;
      }
      if (resolvedBackend === 'openai') {
        setPanelState(ollamaStatus.openaiKeySet ? 'ready' : 'not-configured');
        return;
      }
      if (resolvedBackend === 'mistral') {
        setPanelState(ollamaStatus.mistralKeySet ? 'ready' : 'not-configured');
        return;
      }
      if (resolvedBackend === 'gemini') {
        setPanelState(ollamaStatus.geminiKeySet ? 'ready' : 'not-configured');
        return;
      }
      if (resolvedBackend === 'custom') {
        setPanelState(ollamaStatus.customUrl ? 'ready' : 'not-configured');
        return;
      }

      // Legacy cloud/llama.cpp path
      const status = await api.fetchAiStatus();
      if (!status.licensed) {
        setPanelState('unlicensed');
      } else if (!status.modelLoaded) {
        setModelPath(status.modelPath ?? '');
        setPanelState('no-model');
      } else {
        setPanelState('ready');
      }
    } catch {
      setPanelState('error');
    }
  }, [api]);

  useEffect(() => {
    void checkStatus();
  }, [checkStatus]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pullTimerRef.current !== null) clearTimeout(pullTimerRef.current);
    };
  }, []);

  // APP-13: model download from the setup screen. Polled every 2 s (500 ms
  // exceeded the service's global 100 requests/min limit), cancelled on
  // unmount, and a failed poll is shown instead of silently ending.
  const startSetupPull = useCallback(() => {
    setSetupPulling(true);
    setSetupPullDone(false);
    setSetupPullError('');
    const fail = (): void => {
      if (!mountedRef.current) return;
      setSetupPulling(false);
      setSetupPullError(t('ai.pullStatusFailed'));
    };
    // #54: the service's own text ("Pull failed") is English and names no
    // next step.
    const pullFailed = (): void => {
      if (!mountedRef.current) return;
      setSetupPulling(false);
      setSetupPullError(`${t('ai.pullFailed')} ${t('ai.ollamaInstallHint')}`);
    };
    void api
      .startOllamaPull(ollamaModel)
      .then(({ pullId }) => {
        const poll = (): void => {
          pullTimerRef.current = null;
          if (!mountedRef.current) return;
          void api
            .getPullStatus(pullId)
            .then((prog) => {
              if (!mountedRef.current) return;
              if (prog.error) {
                pullFailed();
              } else if (prog.done) {
                setSetupPullDone(true);
                setSetupPulling(false);
                void checkStatus();
              } else {
                pullTimerRef.current = setTimeout(poll, PULL_POLL_INTERVAL_MS);
              }
            })
            .catch(fail);
        };
        poll();
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return;
        if (err instanceof ServiceApiError && err.status === 429) {
          setSetupPulling(false);
          setSetupPullError(t('jobs.errors.rateLimited'));
        } else pullFailed();
      });
  }, [api, ollamaModel, checkStatus, t]);

  useEffect(() => {
    // #179: a jump, not a glide, under reduced motion.
    messagesEndRef.current?.scrollIntoView({ behavior: scrollBehavior() });
  }, [messages]);

  // ── License activation ───────────────────────────────────────────────

  const handleActivateLicense = useCallback(async () => {
    setLicenseError('');
    try {
      await api.activateAiLicense(licenseKey.trim().toUpperCase());
      await checkStatus();
    } catch {
      setLicenseError(t('ai.licenseError'));
    }
  }, [api, licenseKey, t, checkStatus]);

  // ── Model path configuration ─────────────────────────────────────────

  const handleSetModel = useCallback(async () => {
    setModelError('');
    try {
      await api.setAiModel(modelPath.trim());
      setPanelState('ready');
    } catch {
      setModelError(t('ai.modelError'));
    }
  }, [api, modelPath, t]);

  // ── Chat ─────────────────────────────────────────────────────────────

  const handleSend = useCallback(async () => {
    const text = input.trim();
    if (!text || isSending) return;

    const userMessage: ChatMessage = { role: 'user', content: text };
    const newMessages = [...messages, userMessage];
    setMessages(newMessages);
    setInput('');
    setIsSending(true);

    try {
      const reply = await api.providerChat(newMessages);
      setMessages((prev) => [...prev, { role: 'assistant', content: reply }]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: `⚠ ${t(aiChatErrorKey(err))}`,
        },
      ]);
    } finally {
      setIsSending(false);
      inputRef.current?.focus();
    }
  }, [api, input, isSending, messages, t]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        void handleSend();
      }
    },
    [handleSend],
  );

  // ── Render ───────────────────────────────────────────────────────────

  return (
    <div
      ref={panelRef}
      className="sv-ai-chat"
      role="dialog"
      aria-label={t('ai.title')}
      aria-modal="true"
      data-testid="ai-chat-panel"
    >
      {/* Header */}
      <div className="sv-ai-chat__header">
        <span className="sv-ai-chat__title">{t('ai.title')}</span>
        {panelState === 'ready' && (
          <span className="sv-ai-chat__backend-badge" aria-label={t('ai.backend')}>
            {backend === 'ollama'
              ? `Ollama · ${ollamaModel}`
              : backend === 'anthropic'
                ? 'Anthropic'
                : backend === 'openai'
                  ? 'OpenAI'
                  : backend === 'mistral'
                    ? 'Mistral'
                    : backend === 'gemini'
                      ? 'Gemini'
                      : t('ai.customEndpoint')}
          </span>
        )}
        <button
          ref={closeRef}
          type="button"
          className="sv-btn sv-btn--ghost sv-btn--icon"
          onClick={onClose}
          aria-label={t('common.close')}
          data-testid="ai-chat-close"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <line x1="0" y1="0" x2="12" y2="12" stroke="currentColor" strokeWidth="1.4" />
            <line x1="12" y1="0" x2="0" y2="12" stroke="currentColor" strokeWidth="1.4" />
          </svg>
        </button>
      </div>

      {/* Loading */}
      {panelState === 'loading' && (
        <div className="sv-ai-chat__body sv-ai-chat__body--centered">
          <span className="sv-spinner" aria-hidden="true" />
        </div>
      )}

      {/* Not configured — show inline setup */}
      {panelState === 'not-configured' && (
        <div className="sv-ai-chat__body sv-ai-chat__body--centered">
          <div className="sv-ai-chat__setup">
            <p className="sv-ai-chat__setup-title">{t('ai.setupTitle')}</p>
            <p className="sv-ai-chat__notice">{t('ai.notConfiguredHint')}</p>

            {/* Quick Ollama setup */}
            <div className="sv-ai-chat__setup-option">
              <p className="sv-ai-chat__setup-option-label">{t('ai.setupOllama')}</p>
              {!ollamaRunning ? (
                // #54: a download needs a running Ollama — say what to do.
                <>
                  <p className="sv-help-text" role="status" data-testid="ai-setup-ollama-missing">
                    <span aria-hidden="true">⚠ </span>
                    {t('ai.ollamaNotRunning')} {t('ai.ollamaInstallHint')}
                  </p>
                  <button
                    type="button"
                    className="sv-btn sv-btn--secondary"
                    onClick={() => void checkStatus()}
                  >
                    {t('ai.recheckOllama')}
                  </button>
                </>
              ) : (
                <>
                  {ollamaModelMissing ? (
                    <p className="sv-help-text" role="status" data-testid="ai-setup-model-missing">
                      <span aria-hidden="true">⚠ </span>
                      {t('ai.ollamaModelMissing', { model: ollamaModel })}
                    </p>
                  ) : (
                    <p className="sv-help-text">{t('ai.ollamaModelDefault')}</p>
                  )}
                  <button
                    type="button"
                    className="sv-btn sv-btn--primary"
                    data-testid="ai-setup-pull-btn"
                    onClick={startSetupPull}
                    disabled={setupPulling}
                  >
                    {setupPulling ? t('ai.ollamaDownloading') : t('ai.ollamaDownload')}
                  </button>
                  {setupPulling && (
                    <span className="sv-spinner sv-spinner--sm" aria-hidden="true" />
                  )}
                  {setupPullError && (
                    <p className="sv-help-text" role="alert" data-testid="ai-setup-pull-error">
                      {setupPullError}
                    </p>
                  )}
                  {setupPullDone && (
                    <span style={{ color: 'var(--sv-status-success)', marginLeft: '0.5rem' }}>
                      ✓ {t('ai.ollamaDone')}
                    </span>
                  )}
                </>
              )}
            </div>

            <p className="sv-ai-chat__setup-divider">{t('ai.setupOr')}</p>
            <p className="sv-help-text">{t('ai.goToSettingsHint')}</p>
          </div>
        </div>
      )}

      {/* Error */}
      {panelState === 'error' && (
        <div className="sv-ai-chat__body sv-ai-chat__body--centered">
          <p className="sv-ai-chat__notice">{t('ai.statusError')}</p>
        </div>
      )}

      {/* License activation */}
      {panelState === 'unlicensed' && (
        <div className="sv-ai-chat__body sv-ai-chat__body--centered">
          <div className="sv-ai-chat__unlock">
            <p className="sv-ai-chat__notice">{t('ai.unlicensedNotice')}</p>
            <input
              type="text"
              className="sv-ai-chat__license-input"
              value={licenseKey}
              onChange={(e) => setLicenseKey(e.target.value)}
              placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
              aria-label={t('ai.licenseKey')}
              spellCheck={false}
              data-testid="ai-license-input"
            />
            {licenseError && (
              <p className="sv-ai-chat__error" role="alert">
                {licenseError}
              </p>
            )}
            <button
              type="button"
              className="sv-btn sv-btn--primary"
              onClick={() => void handleActivateLicense()}
              disabled={!licenseKey.trim()}
              data-testid="ai-license-activate"
            >
              {t('ai.activate')}
            </button>
          </div>
        </div>
      )}

      {/* Model path setup */}
      {panelState === 'no-model' && (
        <div className="sv-ai-chat__body sv-ai-chat__body--centered">
          <div className="sv-ai-chat__unlock">
            <p className="sv-ai-chat__notice">{t('ai.noModelNotice')}</p>
            <input
              type="text"
              className="sv-ai-chat__license-input"
              value={modelPath}
              onChange={(e) => setModelPath(e.target.value)}
              placeholder="C:\models\llama-3-8b-instruct.gguf"
              aria-label={t('ai.modelPath')}
              spellCheck={false}
              data-testid="ai-model-path-input"
            />
            {modelError && (
              <p className="sv-ai-chat__error" role="alert">
                {modelError}
              </p>
            )}
            <button
              type="button"
              className="sv-btn sv-btn--primary"
              onClick={() => void handleSetModel()}
              disabled={!modelPath.trim()}
              data-testid="ai-model-load"
            >
              {t('ai.loadModel')}
            </button>
          </div>
        </div>
      )}

      {/* Chat interface */}
      {panelState === 'ready' && (
        <>
          <div className="sv-ai-chat__messages" aria-live="polite" aria-label={t('ai.messages')}>
            {messages.length === 0 && <p className="sv-ai-chat__welcome">{t('ai.welcome')}</p>}
            {messages.map((msg, i) => (
              <div
                key={i}
                className={`sv-ai-chat__message sv-ai-chat__message--${msg.role}`}
                data-testid={`ai-message-${msg.role}`}
              >
                <span className="sv-ai-chat__message-role">
                  {msg.role === 'user' ? t('ai.you') : t('ai.bot')}
                </span>
                <pre className="sv-ai-chat__message-content">{msg.content}</pre>
              </div>
            ))}
            {isSending && (
              <div className="sv-ai-chat__message sv-ai-chat__message--assistant">
                <span className="sv-ai-chat__message-role">{t('ai.bot')}</span>
                <span className="sv-spinner sv-spinner--sm" aria-hidden="true" />
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          <div className="sv-ai-chat__input-row">
            <textarea
              ref={inputRef}
              className="sv-ai-chat__input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={t('ai.inputPlaceholder')}
              rows={2}
              disabled={isSending}
              aria-label={t('ai.inputLabel')}
              data-testid="ai-chat-input"
            />
            <button
              type="button"
              className="sv-btn sv-btn--primary sv-ai-chat__send"
              onClick={() => void handleSend()}
              disabled={isSending || !input.trim()}
              aria-label={t('ai.send')}
              data-testid="ai-chat-send"
            >
              {t('ai.send')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
