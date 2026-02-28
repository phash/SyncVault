// ---------------------------------------------------------------------------
// SyncVault — AI Job Creator Chat Panel (Premium — Local Bot)
// ---------------------------------------------------------------------------
// Floating panel for creating backup jobs via local AI conversation.
// Requires a one-time license key + configured GGUF model (llama.cpp).
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceApi } from '../../hooks/useServiceApi.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

type PanelState = 'loading' | 'unlicensed' | 'no-model' | 'ready' | 'error';

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface AiJobChatPanelProps {
  onClose: () => void;
}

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

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // ── Check AI feature status on mount ────────────────────────────────

  const checkStatus = useCallback(async () => {
    try {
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
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // ── License activation ───────────────────────────────────────────────

  const handleActivateLicense = useCallback(async () => {
    setLicenseError('');
    try {
      await api.activateAiLicense(licenseKey.trim().toUpperCase());
      await checkStatus();
    } catch (err) {
      setLicenseError(err instanceof Error ? err.message : t('ai.licenseError'));
    }
  }, [api, licenseKey, t, checkStatus]);

  // ── Model path configuration ─────────────────────────────────────────

  const handleSetModel = useCallback(async () => {
    setModelError('');
    try {
      await api.setAiModel(modelPath.trim());
      setPanelState('ready');
    } catch (err) {
      setModelError(err instanceof Error ? err.message : t('ai.modelError'));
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
      const reply = await api.aiChat(newMessages);
      setMessages((prev) => [...prev, { role: 'assistant', content: reply }]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: `⚠ ${err instanceof Error ? err.message : t('ai.chatError')}`,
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

  // ── Close on Escape ──────────────────────────────────────────────────

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose]);

  // ── Render ───────────────────────────────────────────────────────────

  return (
    <div
      className="sv-ai-chat"
      role="dialog"
      aria-label={t('ai.title')}
      aria-modal="true"
      data-testid="ai-chat-panel"
    >
      {/* Header */}
      <div className="sv-ai-chat__header">
        <span className="sv-ai-chat__title">{t('ai.title')}</span>
        <button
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
