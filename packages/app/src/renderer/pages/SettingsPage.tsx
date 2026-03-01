// ---------------------------------------------------------------------------
// SyncVault — Settings Page (Redesigned with Tabs)
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { Tabs } from '../components/ui/Tabs.js';
import type { TabItem } from '../components/ui/Tabs.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type SettingsSection = 'general' | 'service' | 'notifications' | 'ai' | 'about';
type Theme = 'light' | 'dark' | 'system';
type ServiceStatus = 'running' | 'stopped' | 'error' | 'unknown';

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function SettingsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation();
  const api = useServiceApi();

  const [activeSection, setActiveSection] = useState<SettingsSection>('general');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState(false);

  // Settings values
  const [language, setLanguage] = useState<string>(i18n.language);
  const [theme, setTheme] = useState<Theme>('system');
  const [serviceStatus, setServiceStatus] = useState<ServiceStatus>('unknown');
  const [autostart, setAutostart] = useState(false);
  const [enableToast, setEnableToast] = useState(true);
  const [enableEmail, setEnableEmail] = useState(false);
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpUser, setSmtpUser] = useState('');
  const [smtpPassword, setSmtpPassword] = useState('');
  const [emailRecipient, setEmailRecipient] = useState('');

  // AI settings
  const [aiBackend, setAiBackend] = useState<'ollama' | 'anthropic'>('ollama');
  const [ollamaModel, setOllamaModel] = useState('phi3:mini');
  const [ollamaRunning, setOllamaRunning] = useState(false);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [ollamaPulling, setOllamaPulling] = useState(false);
  const [ollamaPullDone, setOllamaPullDone] = useState(false);
  const [aiSaving, setAiSaving] = useState(false);
  // Anthropic settings
  const [anthropicKey, setAnthropicKey] = useState('');
  const [anthropicModel, setAnthropicModel] = useState('claude-haiku-4-5-20251001');
  const [anthropicModels, setAnthropicModels] = useState<string[]>([]);
  const [anthropicKeySet, setAnthropicKeySet] = useState(false);
  const [anthropicTesting, setAnthropicTesting] = useState(false);
  const [anthropicKeyValid, setAnthropicKeyValid] = useState<boolean | null>(null);

  // -- Load -----------------------------------------------------------------

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const settings = await api.fetchSettings();
      if (settings['language']) setLanguage(settings['language']);
      if (settings['theme']) setTheme(settings['theme'] as Theme);
      if (settings['autostart']) setAutostart(settings['autostart'] === 'true');
      if (settings['enableToast']) setEnableToast(settings['enableToast'] !== 'false');
      if (settings['enableEmail']) setEnableEmail(settings['enableEmail'] === 'true');
      if (settings['smtpHost']) setSmtpHost(settings['smtpHost']);
      if (settings['smtpPort']) setSmtpPort(settings['smtpPort']);
      if (settings['smtpUser']) setSmtpUser(settings['smtpUser']);
      if (settings['smtpPassword']) setSmtpPassword(settings['smtpPassword']);
      if (settings['emailRecipient']) setEmailRecipient(settings['emailRecipient']);
      // AI settings
      const ollamaStatus = await api.fetchOllamaStatus().catch(() => null);
      if (ollamaStatus) {
        setAiBackend(ollamaStatus.backend ?? 'ollama');
        setOllamaModel(ollamaStatus.ollamaModel ?? 'phi3:mini');
        setOllamaRunning(ollamaStatus.running ?? false);
        setOllamaModels(ollamaStatus.models ?? []);
        setAnthropicKeySet(ollamaStatus.anthropicKeySet ?? false);
        setAnthropicModel(ollamaStatus.anthropicModel ?? 'claude-haiku-4-5-20251001');
        setAnthropicModels(ollamaStatus.availableAnthropicModels ?? []);
      }
    } catch {
      // Service unavailable — use defaults
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    if (window.syncvault?.service) {
      void window.syncvault.service
        .getStatus()
        .then(setServiceStatus)
        .catch(() => {
          setServiceStatus('unknown');
        });
    }
  }, []);

  // -- Save -----------------------------------------------------------------

  const handleSave = useCallback(async () => {
    setSaving(true);
    setSaveMessage(null);
    setSaveError(false);
    try {
      await api.updateSettings({
        language,
        theme,
        autostart: String(autostart),
        enableToast: String(enableToast),
        enableEmail: String(enableEmail),
        smtpHost,
        smtpPort,
        smtpUser,
        smtpPassword,
        emailRecipient,
      });
      if (language !== i18n.language) {
        await i18n.changeLanguage(language);
      }
      setSaveMessage(t('settings.saved'));
      setSaveError(false);
    } catch {
      setSaveMessage(t('settings.saveError'));
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  }, [
    api,
    language,
    theme,
    autostart,
    enableToast,
    enableEmail,
    smtpHost,
    smtpPort,
    smtpUser,
    smtpPassword,
    emailRecipient,
    i18n,
    t,
  ]);

  // -- Render ---------------------------------------------------------------

  if (loading) {
    return (
      <section className="sv-page sv-page--settings" aria-busy="true" data-testid="page-settings">
        <div aria-live="polite" role="status">
          <p className="sv-loading">
            <span className="sv-spinner" aria-hidden="true" />
            {t('settings.loading')}
          </p>
        </div>
      </section>
    );
  }

  const handleSaveAiSettings = async (): Promise<void> => {
    setAiSaving(true);
    try {
      await api.updateAiSettings({
        backend: aiBackend,
        ollamaModel,
        ...(anthropicKey ? { anthropicKey } : {}),
        anthropicModel,
      });
    } finally {
      setAiSaving(false);
    }
  };

  const handleTestAnthropicKey = async (): Promise<void> => {
    const key = anthropicKey.trim();
    if (!key) return;
    setAnthropicTesting(true);
    setAnthropicKeyValid(null);
    try {
      const result = await api.testAnthropicKey(key);
      setAnthropicKeyValid(result.valid);
    } catch {
      setAnthropicKeyValid(false);
    } finally {
      setAnthropicTesting(false);
    }
  };

  const handlePullModel = async (): Promise<void> => {
    setOllamaPulling(true);
    setOllamaPullDone(false);
    try {
      await api.pullOllamaModel(ollamaModel);
      setOllamaPullDone(true);
      // Refresh model list
      const status = await api.fetchOllamaStatus();
      setOllamaModels(status.models);
    } finally {
      setOllamaPulling(false);
    }
  };

  const tabs: TabItem[] = [
    { key: 'general', label: t('settings.general') },
    { key: 'service', label: t('settings.service') },
    { key: 'notifications', label: t('settings.notifications') },
    { key: 'ai', label: t('ai.backend') },
    { key: 'about', label: t('settings.about') },
  ];

  return (
    <section className="sv-page sv-page--settings" data-testid="page-settings">
      {/* Page header */}
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title">{t('settings.title')}</h2>
          <p className="sv-page__subtitle">{t('settings.subtitle')}</p>
        </div>
      </div>

      {/* Tabs */}
      <Tabs
        tabs={tabs}
        activeTab={activeSection}
        onTabChange={(key) => setActiveSection(key as SettingsSection)}
        idPrefix="settings"
      >
        {/* ── General ──────────────────────────────────────────── */}
        {activeSection === 'general' && (
          <div className="sv-section-card">
            <h3 className="sv-section-card__title">{t('settings.general')}</h3>

            <div className="sv-form-group">
              <label htmlFor="settings-language" className="sv-label">
                {t('settings.language')}
              </label>
              <select
                id="settings-language"
                className="sv-select"
                style={{ maxWidth: 240 }}
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
              >
                <option value="de">{t('settings.languageDe')}</option>
                <option value="en">{t('settings.languageEn')}</option>
              </select>
            </div>

            <div className="sv-form-group" role="radiogroup" aria-label={t('settings.theme')}>
              <span className="sv-label">{t('settings.theme')}</span>
              <div
                className="sv-radio-group sv-radio-group--horizontal"
                style={{ marginTop: 'var(--sv-space-2)' }}
              >
                {(['light', 'dark', 'system'] as const).map((themeOption) => (
                  <label key={themeOption} className="sv-radio-label">
                    <input
                      type="radio"
                      name="theme"
                      value={themeOption}
                      checked={theme === themeOption}
                      onChange={() => setTheme(themeOption)}
                    />
                    <span>
                      {t(
                        `settings.theme${themeOption.charAt(0).toUpperCase() + themeOption.slice(1)}`,
                      )}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ── Service ───────────────────────────────────────────── */}
        {activeSection === 'service' && (
          <div className="sv-section-card">
            <h3 className="sv-section-card__title">{t('settings.service')}</h3>

            <div className="sv-form-group">
              <span className="sv-label">{t('settings.serviceStatus')}</span>
              <div style={{ marginTop: 'var(--sv-space-2)' }}>
                <span
                  className={`sv-service-badge sv-service-badge--${serviceStatus}`}
                  role="status"
                  aria-live="polite"
                >
                  {serviceStatus === 'running' && `\u2713 ${t('settings.serviceRunning')}`}
                  {serviceStatus === 'stopped' && `\u25CB ${t('settings.serviceStopped')}`}
                  {serviceStatus === 'error' && `\u2717 ${t('settings.serviceError')}`}
                  {serviceStatus === 'unknown' && t('common.unknown')}
                </span>
              </div>
            </div>

            <div className="sv-form-group">
              <span className="sv-label">{t('settings.serviceActions')}</span>
              <div className="sv-btn-group" style={{ marginTop: 'var(--sv-space-2)' }}>
                <button
                  type="button"
                  className="sv-btn sv-btn--secondary"
                  aria-label={t('settings.startService')}
                >
                  {t('settings.startService')}
                </button>
                <button
                  type="button"
                  className="sv-btn sv-btn--secondary"
                  aria-label={t('settings.stopService')}
                >
                  {t('settings.stopService')}
                </button>
                <button
                  type="button"
                  className="sv-btn sv-btn--secondary"
                  aria-label={t('settings.restartService')}
                >
                  {t('settings.restartService')}
                </button>
              </div>
            </div>

            <div className="sv-form-group">
              <label className="sv-checkbox-label">
                <input
                  type="checkbox"
                  checked={autostart}
                  onChange={(e) => setAutostart(e.target.checked)}
                />
                <span>{t('settings.autostart')}</span>
              </label>
              <p className="sv-help-text">{t('settings.autostartHint')}</p>
            </div>
          </div>
        )}

        {/* ── Notifications ─────────────────────────────────────── */}
        {activeSection === 'notifications' && (
          <div className="sv-section-card">
            <h3 className="sv-section-card__title">{t('settings.notifications')}</h3>

            <div className="sv-form-group">
              <label className="sv-checkbox-label">
                <input
                  type="checkbox"
                  checked={enableToast}
                  onChange={(e) => setEnableToast(e.target.checked)}
                />
                <span>{t('settings.enableToast')}</span>
              </label>
              <p className="sv-help-text">{t('settings.enableToastHint')}</p>
            </div>

            <div className="sv-form-group">
              <label className="sv-checkbox-label">
                <input
                  type="checkbox"
                  checked={enableEmail}
                  onChange={(e) => setEnableEmail(e.target.checked)}
                />
                <span>{t('settings.enableEmail')}</span>
              </label>
              <p className="sv-help-text">{t('settings.enableEmailHint')}</p>
            </div>

            {enableEmail && (
              <fieldset className="sv-email-config">
                <legend
                  className="sv-label"
                  style={{ marginBottom: 'var(--sv-space-3)', display: 'block' }}
                >
                  {t('settings.smtpConfig')}
                </legend>

                <div className="sv-form-row">
                  <div className="sv-form-group sv-form-group--grow">
                    <label htmlFor="smtp-host" className="sv-label">
                      {t('settings.smtpHost')}
                    </label>
                    <input
                      id="smtp-host"
                      type="text"
                      className="sv-input"
                      value={smtpHost}
                      onChange={(e) => setSmtpHost(e.target.value)}
                      placeholder="mail.example.com"
                    />
                  </div>
                  <div className="sv-form-group">
                    <label htmlFor="smtp-port" className="sv-label">
                      {t('settings.smtpPort')}
                    </label>
                    <input
                      id="smtp-port"
                      type="text"
                      className="sv-input sv-input--narrow"
                      value={smtpPort}
                      onChange={(e) => setSmtpPort(e.target.value)}
                    />
                  </div>
                </div>

                <div className="sv-form-row">
                  <div className="sv-form-group sv-form-group--grow">
                    <label htmlFor="smtp-user" className="sv-label">
                      {t('settings.smtpUser')}
                    </label>
                    <input
                      id="smtp-user"
                      type="text"
                      className="sv-input"
                      value={smtpUser}
                      onChange={(e) => setSmtpUser(e.target.value)}
                      autoComplete="username"
                    />
                  </div>
                  <div className="sv-form-group sv-form-group--grow">
                    <label htmlFor="smtp-password" className="sv-label">
                      {t('settings.smtpPassword')}
                    </label>
                    <input
                      id="smtp-password"
                      type="password"
                      className="sv-input"
                      value={smtpPassword}
                      onChange={(e) => setSmtpPassword(e.target.value)}
                      autoComplete="current-password"
                    />
                  </div>
                </div>

                <div className="sv-form-group">
                  <label htmlFor="email-recipient" className="sv-label">
                    {t('settings.emailRecipient')}
                  </label>
                  <input
                    id="email-recipient"
                    type="email"
                    className="sv-input"
                    style={{ maxWidth: 320 }}
                    value={emailRecipient}
                    onChange={(e) => setEmailRecipient(e.target.value)}
                    placeholder="you@example.com"
                  />
                </div>

                <button type="button" className="sv-btn sv-btn--secondary">
                  {t('settings.testEmail')}
                </button>
              </fieldset>
            )}
          </div>
        )}

        {/* ── AI-Assistent ─────────────────────────────────────── */}
        {activeSection === 'ai' && (
          <div className="sv-section-card">
            <h3 className="sv-section-card__title">{t('ai.sectionTitle')}</h3>

            {/* Backend toggle */}
            <div className="sv-form-group">
              <label className="sv-label">{t('ai.backend')}</label>
              <div className="sv-toolbar__filters" role="radiogroup" aria-label={t('ai.backend')}>
                {(['ollama', 'anthropic'] as const).map((b) => (
                  <button
                    key={b}
                    type="button"
                    role="radio"
                    aria-checked={aiBackend === b}
                    className={`sv-btn sv-btn--filter ${aiBackend === b ? 'sv-btn--filter-active' : ''}`}
                    onClick={() => setAiBackend(b)}
                  >
                    {b === 'ollama' ? t('ai.local') : t('ai.anthropic')}
                  </button>
                ))}
              </div>
            </div>

            {/* Ollama-specific settings */}
            {aiBackend === 'ollama' && (
              <>
                <div className="sv-form-group">
                  <p className="sv-help-text">
                    {ollamaRunning ? (
                      <span style={{ color: 'var(--sv-status-success)' }}>● Ollama läuft</span>
                    ) : (
                      <>
                        <span style={{ color: 'var(--sv-status-error)' }}>
                          ● {t('ai.ollamaNotRunning')}
                        </span>{' '}
                        — {t('ai.ollamaInstallHint')}
                      </>
                    )}
                  </p>
                </div>

                <div className="sv-form-group">
                  <label htmlFor="ollama-model" className="sv-label">
                    {t('ai.ollamaModel')}
                  </label>
                  {ollamaModels.length > 0 ? (
                    <select
                      id="ollama-model"
                      className="sv-input"
                      value={ollamaModel}
                      onChange={(e) => setOllamaModel(e.target.value)}
                    >
                      {ollamaModels.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="ollama-model"
                      type="text"
                      className="sv-input"
                      value={ollamaModel}
                      onChange={(e) => setOllamaModel(e.target.value)}
                      placeholder={t('ai.ollamaModelDefault')}
                    />
                  )}
                  <p className="sv-help-text">{t('ai.ollamaModelDefault')}</p>
                </div>

                <div className="sv-form-group">
                  <button
                    type="button"
                    className="sv-btn sv-btn--secondary"
                    onClick={() => void handlePullModel()}
                    disabled={ollamaPulling || !ollamaRunning}
                    title={!ollamaRunning ? t('ai.ollamaNotRunning') : undefined}
                  >
                    {ollamaPulling ? t('ai.ollamaDownloading') : t('ai.ollamaDownload')}
                  </button>
                  {ollamaPulling && (
                    <span className="sv-spinner sv-spinner--sm" aria-hidden="true" />
                  )}
                  {ollamaPullDone && (
                    <span style={{ color: 'var(--sv-status-success)', marginLeft: '0.5rem' }}>
                      ✓ {t('ai.ollamaDone')}
                    </span>
                  )}
                </div>
              </>
            )}

            {/* Anthropic-specific settings */}
            {aiBackend === 'anthropic' && (
              <>
                <div className="sv-form-group">
                  <label htmlFor="anthropic-key" className="sv-label">
                    {t('ai.anthropicKey')}
                  </label>
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                    <input
                      id="anthropic-key"
                      type="password"
                      className="sv-input"
                      style={{ maxWidth: 340 }}
                      value={anthropicKey}
                      onChange={(e) => {
                        setAnthropicKey(e.target.value);
                        setAnthropicKeyValid(null);
                      }}
                      placeholder={anthropicKeySet ? '••••••••••••••••' : 'sk-ant-…'}
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="sv-btn sv-btn--secondary"
                      onClick={() => void handleTestAnthropicKey()}
                      disabled={anthropicTesting || !anthropicKey.trim()}
                    >
                      {anthropicTesting ? t('ai.anthropicTesting') : t('ai.anthropicTest')}
                    </button>
                  </div>
                  {anthropicKeySet && !anthropicKey && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-success)' }}>
                      ✓ {t('ai.anthropicKeyStored')}
                    </p>
                  )}
                  {anthropicKeyValid === true && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-success)' }}>
                      ✓ {t('ai.anthropicKeyValid')}
                    </p>
                  )}
                  {anthropicKeyValid === false && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-error)' }}>
                      ✗ {t('ai.anthropicKeyInvalid')}
                    </p>
                  )}
                </div>

                <div className="sv-form-group">
                  <label htmlFor="anthropic-model" className="sv-label">
                    {t('ai.anthropicModel')}
                  </label>
                  <select
                    id="anthropic-model"
                    className="sv-input"
                    style={{ maxWidth: 280 }}
                    value={anthropicModel}
                    onChange={(e) => setAnthropicModel(e.target.value)}
                  >
                    {(anthropicModels.length > 0
                      ? anthropicModels
                      : ['claude-haiku-4-5-20251001', 'claude-sonnet-4-6', 'claude-opus-4-6']
                    ).map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}

            <div className="sv-form-actions">
              <button
                type="button"
                className="sv-btn sv-btn--primary"
                onClick={() => void handleSaveAiSettings()}
                disabled={aiSaving}
              >
                {aiSaving ? t('common.saving') : t('common.save')}
              </button>
            </div>
          </div>
        )}

        {/* ── About ────────────────────────────────────────────── */}
        {activeSection === 'about' && (
          <div className="sv-section-card">
            <h3 className="sv-section-card__title">{t('settings.about')}</h3>
            <dl className="sv-about-list">
              <div className="sv-about-list__item">
                <dt>{t('settings.version')}</dt>
                <dd>0.1.0</dd>
              </div>
              <div className="sv-about-list__item">
                <dt>{t('settings.website')}</dt>
                <dd>
                  <a href="https://syncvault.app" target="_blank" rel="noopener noreferrer">
                    syncvault.app
                  </a>
                </dd>
              </div>
              <div className="sv-about-list__item">
                <dt>{t('settings.repository')}</dt>
                <dd>
                  <a
                    href="https://github.com/syncvault/syncvault"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    GitHub
                  </a>
                </dd>
              </div>
              <div className="sv-about-list__item">
                <dt>{t('settings.license')}</dt>
                <dd>UNLICENSED</dd>
              </div>
            </dl>
          </div>
        )}
      </Tabs>

      {/* ── Save bar ─────────────────────────────────────────── */}
      {activeSection !== 'about' && (
        <div className="sv-save-bar">
          {saveMessage && (
            <span
              className={`sv-save-bar__message${saveError ? ' sv-save-bar__message--error' : ''}`}
              role="status"
              aria-live="polite"
            >
              {saveMessage}
            </span>
          )}
          <button
            type="button"
            className="sv-btn sv-btn--primary"
            onClick={() => void handleSave()}
            disabled={saving}
            aria-busy={saving}
          >
            {saving ? t('common.loading') : t('settings.save')}
          </button>
        </div>
      )}
    </section>
  );
}
