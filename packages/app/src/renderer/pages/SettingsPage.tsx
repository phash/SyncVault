// ---------------------------------------------------------------------------
// SyncVault — Settings Page (Redesigned with Tabs)
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceApi } from '../hooks/useServiceApi.js';
import type { BackupListItem } from '../hooks/useServiceApi.js';
import { usePipelineSettings } from '../hooks/usePipelineSettings.js';
import { Tabs } from '../components/ui/Tabs.js';
import type { TabItem } from '../components/ui/Tabs.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { AllowedRootsSettings } from '../components/AllowedRootsSettings.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type SettingsSection =
  | 'general'
  | 'service'
  | 'notifications'
  | 'ai'
  | 'paths'
  | 'pipeline'
  | 'backup'
  | 'about';
type Theme = 'light' | 'dark' | 'system';
type ServiceStatus = 'running' | 'stopped' | 'error' | 'unknown';

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function SettingsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation();
  const api = useServiceApi();
  const pipelineSettings = usePipelineSettings();

  const [activeSection, setActiveSection] = useState<SettingsSection>('general');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState(false);
  const [appVersion, setAppVersion] = useState<string>('');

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
  type AiBackend = 'ollama' | 'anthropic' | 'openai' | 'mistral' | 'gemini' | 'custom';
  const [aiBackend, setAiBackend] = useState<AiBackend>('ollama');
  const [ollamaModel, setOllamaModel] = useState('phi3:mini');
  const [ollamaRunning, setOllamaRunning] = useState(false);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [ollamaPulling, setOllamaPulling] = useState(false);
  const [ollamaPullDone, setOllamaPullDone] = useState(false);
  const [pullId, setPullId] = useState<string | null>(null);
  const [pullPercent, setPullPercent] = useState(0);
  const [pullStatus, setPullStatus] = useState('');
  const [pullError, setPullError] = useState('');
  const [aiSaving, setAiSaving] = useState(false);
  // Anthropic settings
  const [anthropicKey, setAnthropicKey] = useState('');
  const [anthropicModel, setAnthropicModel] = useState('claude-haiku-4-5-20251001');
  const [anthropicModels, setAnthropicModels] = useState<string[]>([]);
  const [anthropicKeySet, setAnthropicKeySet] = useState(false);
  const [anthropicTesting, setAnthropicTesting] = useState(false);
  const [anthropicKeyValid, setAnthropicKeyValid] = useState<boolean | null>(null);
  // OpenAI settings
  const [openaiKey, setOpenaiKey] = useState('');
  const [openaiModel, setOpenaiModel] = useState('gpt-4o-mini');
  const [openaiKeySet, setOpenaiKeySet] = useState(false);
  const [openaiTesting, setOpenaiTesting] = useState(false);
  const [openaiValid, setOpenaiValid] = useState<boolean | null>(null);
  // Mistral settings
  const [mistralKey, setMistralKey] = useState('');
  const [mistralModel, setMistralModel] = useState('mistral-small-latest');
  const [mistralKeySet, setMistralKeySet] = useState(false);
  const [mistralTesting, setMistralTesting] = useState(false);
  const [mistralValid, setMistralValid] = useState<boolean | null>(null);
  // Gemini settings
  const [geminiKey, setGeminiKey] = useState('');
  const [geminiModel, setGeminiModel] = useState('gemini-2.0-flash');
  const [geminiKeySet, setGeminiKeySet] = useState(false);
  const [geminiTesting, setGeminiTesting] = useState(false);
  const [geminiValid, setGeminiValid] = useState<boolean | null>(null);
  // Custom endpoint settings
  const [customUrl, setCustomUrl] = useState('');
  const [customKey, setCustomKey] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [customKeySet, setCustomKeySet] = useState(false);
  const [customTesting, setCustomTesting] = useState(false);
  const [customValid, setCustomValid] = useState<boolean | null>(null);

  // Backup state
  const [backups, setBackups] = useState<BackupListItem[]>([]);
  const [backupMsg, setBackupMsg] = useState<string>('');
  const [backupBusy, setBackupBusy] = useState(false);
  const [restoreConfirm, setRestoreConfirm] = useState<{
    source: string;
  } | null>(null);

  // -- Load -----------------------------------------------------------------

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const settings = await api.fetchSettings();
      if (settings['language']) {
        setLanguage(settings['language']);
        if (settings['language'] !== i18n.language) {
          await i18n.changeLanguage(settings['language']);
        }
      }
      if (settings['theme']) setTheme(settings['theme'] as Theme);
      // Read autostart state from the OS (authoritative) rather than from the
      // DB — the user may have toggled the login item via Windows Task Manager.
      if (window.syncvault?.app?.getAutostart) {
        const osAutostart = await window.syncvault.app.getAutostart();
        setAutostart(osAutostart);
      } else if (settings['autostart']) {
        setAutostart(settings['autostart'] === 'true');
      }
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
        setOpenaiKeySet(ollamaStatus.openaiKeySet ?? false);
        setOpenaiModel(ollamaStatus.openaiModel ?? 'gpt-4o-mini');
        setMistralKeySet(ollamaStatus.mistralKeySet ?? false);
        setMistralModel(ollamaStatus.mistralModel ?? 'mistral-small-latest');
        setGeminiKeySet(ollamaStatus.geminiKeySet ?? false);
        setGeminiModel(ollamaStatus.geminiModel ?? 'gemini-2.0-flash');
        setCustomUrl(ollamaStatus.customUrl ?? '');
        setCustomKeySet(ollamaStatus.customKeySet ?? false);
        setCustomModel(ollamaStatus.customModel ?? '');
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

  useEffect(() => {
    if (window.syncvault?.app) {
      void window.syncvault.app
        .getVersion()
        .then(setAppVersion)
        .catch((error: unknown) => {
          console.warn('Failed to fetch app version:', error);
          setAppVersion('unknown');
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
      // Set the OS login item so the app actually starts at boot.
      if (window.syncvault?.app?.setAutostart) {
        await window.syncvault.app.setAutostart(autostart);
      }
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

  // -- Backup ---------------------------------------------------------------

  const loadBackups = useCallback(async () => {
    try {
      setBackups(await api.listBackups());
    } catch {
      /* listing is best-effort */
    }
  }, [api]);

  useEffect(() => {
    if (activeSection === 'backup') void loadBackups();
  }, [activeSection, loadBackups]);

  const handleCreateBackup = useCallback(async () => {
    setBackupBusy(true);
    setBackupMsg(t('settings.backup.creating'));
    try {
      let dir: string | undefined;
      if (window.syncvault?.dialog?.openDirectory) {
        dir = (await window.syncvault.dialog.openDirectory()) ?? undefined;
      }
      const res = await api.createBackup(dir);
      setBackupMsg(t('settings.backup.created', { dir: res.backupDir }));
      await loadBackups();
    } catch {
      setBackupMsg(t('settings.backup.createError'));
    } finally {
      setBackupBusy(false);
    }
  }, [api, t, loadBackups]);

  const handleRestoreConfirmed = useCallback(
    async (source: string) => {
      setRestoreConfirm(null);
      setBackupBusy(true);
      setBackupMsg(t('settings.backup.restoring'));
      const res = await window.syncvault?.backup?.restore(source);
      if (res?.success) {
        setBackupMsg(t('settings.backup.restored'));
        setTimeout(() => window.location.reload(), 1500);
      } else {
        setBackupMsg(t('settings.backup.restoreError'));
        setBackupBusy(false);
      }
    },
    [t],
  );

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
        ...(openaiKey ? { openaiKey } : {}),
        openaiModel,
        ...(mistralKey ? { mistralKey } : {}),
        mistralModel,
        ...(geminiKey ? { geminiKey } : {}),
        geminiModel,
        customUrl,
        ...(customKey ? { customKey } : {}),
        customModel,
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
      const result = await api.testProvider({
        provider: 'anthropic',
        apiKey: key,
        model: anthropicModel,
      });
      setAnthropicKeyValid(result.valid);
    } catch {
      setAnthropicKeyValid(false);
    } finally {
      setAnthropicTesting(false);
    }
  };

  const makeTestHandler =
    (
      provider: 'openai' | 'mistral' | 'gemini' | 'custom',
      apiKey: string,
      model: string,
      setTesting: (v: boolean) => void,
      setValid: (v: boolean | null) => void,
    ) =>
    async (): Promise<void> => {
      if (!apiKey.trim() && provider !== 'custom') return;
      if (provider === 'custom' && !customUrl.trim()) return;
      setTesting(true);
      setValid(null);
      try {
        const result = await api.testProvider({
          provider,
          apiKey: apiKey.trim() || undefined,
          baseUrl: provider === 'custom' ? customUrl.trim() : undefined,
          model: model || undefined,
        });
        setValid(result.valid);
      } catch {
        setValid(false);
      } finally {
        setTesting(false);
      }
    };

  const handlePullModel = async (): Promise<void> => {
    setOllamaPulling(true);
    setOllamaPullDone(false);
    setPullPercent(0);
    setPullStatus('');
    setPullError('');
    try {
      const { pullId: newId } = await api.startOllamaPull(ollamaModel);
      setPullId(newId);
      // Polling loop
      const poll = async (): Promise<void> => {
        const prog = await api.getPullStatus(newId).catch(() => null);
        if (!prog) return;
        setPullPercent(prog.percent);
        setPullStatus(prog.status);
        if (prog.error) {
          setPullError(prog.error);
          setPullId(null);
          setOllamaPulling(false);
          return;
        }
        if (prog.done) {
          setPullId(null);
          setOllamaPullDone(true);
          setOllamaPulling(false);
          const status = await api.fetchOllamaStatus().catch(() => null);
          if (status) setOllamaModels(status.models);
          return;
        }
        setTimeout(() => void poll(), 500);
      };
      void poll();
    } catch (err) {
      setPullError(err instanceof Error ? err.message : 'Pull failed');
      setOllamaPulling(false);
    }
  };

  const tabs: TabItem[] = [
    { key: 'general', label: t('settings.general') },
    { key: 'service', label: t('settings.service') },
    { key: 'notifications', label: t('settings.notifications') },
    { key: 'paths', label: t('settings.paths.tab') },
    { key: 'ai', label: t('ai.backend') },
    { key: 'pipeline', label: t('settings.pipelineSection') },
    { key: 'backup', label: t('settings.backup.tab') },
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
                <option value="it">{t('settings.languageIt')}</option>
                <option value="fr">{t('settings.languageFr')}</option>
                <option value="es">{t('settings.languageEs')}</option>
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
                {/* K2 (audit v0.4.2): the service is embedded in the Electron
                     main process. Start/Stop without closing the window is
                     meaningless — the window would keep running against a
                     dead backend. We collapse Start/Stop into a single
                     Restart action that relaunches the app (which also
                     recovers from a failed initial start). */}
                <button
                  type="button"
                  className="sv-btn sv-btn--secondary"
                  aria-label={t('settings.restartService')}
                  onClick={() => {
                    if (window.syncvault?.service?.restart) {
                      void window.syncvault.service.restart();
                    }
                  }}
                >
                  {t('settings.restartService')}
                </button>
              </div>
              <p className="sv-help-text">{t('settings.restartServiceHint')}</p>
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

            {/* Backend selection */}
            <div className="sv-form-group">
              <label className="sv-label">{t('ai.backend')}</label>
              <div className="sv-toolbar__filters" role="radiogroup" aria-label={t('ai.backend')}>
                {(
                  [
                    ['ollama', t('ai.local')],
                    ['anthropic', 'Anthropic'],
                    ['openai', 'OpenAI'],
                    ['mistral', 'Mistral'],
                    ['gemini', 'Gemini'],
                    ['custom', t('ai.customEndpoint')],
                  ] as [AiBackend, string][]
                ).map(([b, label]) => (
                  <button
                    key={b}
                    type="button"
                    role="radio"
                    aria-checked={aiBackend === b}
                    className={`sv-btn sv-btn--filter ${aiBackend === b ? 'sv-btn--filter-active' : ''}`}
                    onClick={() => setAiBackend(b)}
                  >
                    {label}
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
                      <span style={{ color: 'var(--sv-status-success)' }}>
                        ● {t('ai.ollamaRunning')}
                      </span>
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
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                    <button
                      type="button"
                      className="sv-btn sv-btn--secondary"
                      onClick={() => void handlePullModel()}
                      disabled={ollamaPulling || !ollamaRunning}
                      title={!ollamaRunning ? t('ai.ollamaNotRunning') : undefined}
                    >
                      {ollamaPulling ? t('ai.ollamaDownloading') : t('ai.ollamaDownload')}
                    </button>
                    {ollamaPulling && pullId && (
                      <button
                        type="button"
                        className="sv-btn sv-btn--ghost"
                        onClick={() => {
                          void api.cancelOllamaPull(pullId).catch(() => undefined);
                          setPullId(null);
                          setOllamaPulling(false);
                        }}
                      >
                        {t('ai.cancelDownload')}
                      </button>
                    )}
                  </div>
                  {ollamaPulling && (
                    <div style={{ marginTop: 'var(--sv-space-2)' }}>
                      <progress
                        value={pullPercent}
                        max={100}
                        style={{ width: '100%', maxWidth: 300 }}
                        aria-label={`${pullPercent}%`}
                      />
                      <p className="sv-help-text" aria-live="polite">
                        {pullPercent}% — {pullStatus}
                      </p>
                    </div>
                  )}
                  {pullError && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-error)' }}>
                      {pullError}
                    </p>
                  )}
                  {ollamaPullDone && (
                    <span style={{ color: 'var(--sv-status-success)' }}>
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

            {/* OpenAI-specific settings */}
            {aiBackend === 'openai' && (
              <>
                <div className="sv-form-group">
                  <label htmlFor="openai-key" className="sv-label">
                    {t('ai.openaiKey')}
                  </label>
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                    <input
                      id="openai-key"
                      type="password"
                      className="sv-input"
                      style={{ maxWidth: 340 }}
                      value={openaiKey}
                      onChange={(e) => {
                        setOpenaiKey(e.target.value);
                        setOpenaiValid(null);
                      }}
                      placeholder={openaiKeySet ? '••••••••••••••••' : 'sk-…'}
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="sv-btn sv-btn--secondary"
                      onClick={() =>
                        void makeTestHandler(
                          'openai',
                          openaiKey,
                          openaiModel,
                          setOpenaiTesting,
                          setOpenaiValid,
                        )()
                      }
                      disabled={openaiTesting || !openaiKey.trim()}
                    >
                      {openaiTesting ? t('ai.openaiTesting') : t('ai.openaiTest')}
                    </button>
                  </div>
                  {openaiKeySet && !openaiKey && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-success)' }}>
                      ✓ {t('ai.openaiKeyStored')}
                    </p>
                  )}
                  {openaiValid === true && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-success)' }}>
                      ✓ {t('ai.openaiKeyValid')}
                    </p>
                  )}
                  {openaiValid === false && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-error)' }}>
                      ✗ {t('ai.openaiKeyInvalid')}
                    </p>
                  )}
                </div>
                <div className="sv-form-group">
                  <label htmlFor="openai-model" className="sv-label">
                    {t('ai.openaiModel')}
                  </label>
                  <input
                    id="openai-model"
                    type="text"
                    className="sv-input"
                    style={{ maxWidth: 240 }}
                    value={openaiModel}
                    onChange={(e) => setOpenaiModel(e.target.value)}
                    placeholder="gpt-4o-mini"
                  />
                </div>
              </>
            )}

            {/* Mistral-specific settings */}
            {aiBackend === 'mistral' && (
              <>
                <div className="sv-form-group">
                  <label htmlFor="mistral-key" className="sv-label">
                    {t('ai.mistralKey')}
                  </label>
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                    <input
                      id="mistral-key"
                      type="password"
                      className="sv-input"
                      style={{ maxWidth: 340 }}
                      value={mistralKey}
                      onChange={(e) => {
                        setMistralKey(e.target.value);
                        setMistralValid(null);
                      }}
                      placeholder={mistralKeySet ? '••••••••••••••••' : '…'}
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="sv-btn sv-btn--secondary"
                      onClick={() =>
                        void makeTestHandler(
                          'mistral',
                          mistralKey,
                          mistralModel,
                          setMistralTesting,
                          setMistralValid,
                        )()
                      }
                      disabled={mistralTesting || !mistralKey.trim()}
                    >
                      {mistralTesting ? t('ai.mistralTesting') : t('ai.mistralTest')}
                    </button>
                  </div>
                  {mistralKeySet && !mistralKey && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-success)' }}>
                      ✓ {t('ai.mistralKeyStored')}
                    </p>
                  )}
                  {mistralValid === true && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-success)' }}>
                      ✓ {t('ai.mistralKeyValid')}
                    </p>
                  )}
                  {mistralValid === false && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-error)' }}>
                      ✗ {t('ai.mistralKeyInvalid')}
                    </p>
                  )}
                </div>
                <div className="sv-form-group">
                  <label htmlFor="mistral-model" className="sv-label">
                    {t('ai.mistralModel')}
                  </label>
                  <input
                    id="mistral-model"
                    type="text"
                    className="sv-input"
                    style={{ maxWidth: 240 }}
                    value={mistralModel}
                    onChange={(e) => setMistralModel(e.target.value)}
                    placeholder="mistral-small-latest"
                  />
                </div>
              </>
            )}

            {/* Gemini-specific settings */}
            {aiBackend === 'gemini' && (
              <>
                <div className="sv-form-group">
                  <label htmlFor="gemini-key" className="sv-label">
                    {t('ai.geminiKey')}
                  </label>
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                    <input
                      id="gemini-key"
                      type="password"
                      className="sv-input"
                      style={{ maxWidth: 340 }}
                      value={geminiKey}
                      onChange={(e) => {
                        setGeminiKey(e.target.value);
                        setGeminiValid(null);
                      }}
                      placeholder={geminiKeySet ? '••••••••••••••••' : 'AIza…'}
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="sv-btn sv-btn--secondary"
                      onClick={() =>
                        void makeTestHandler(
                          'gemini',
                          geminiKey,
                          geminiModel,
                          setGeminiTesting,
                          setGeminiValid,
                        )()
                      }
                      disabled={geminiTesting || !geminiKey.trim()}
                    >
                      {geminiTesting ? t('ai.geminiTesting') : t('ai.geminiTest')}
                    </button>
                  </div>
                  {geminiKeySet && !geminiKey && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-success)' }}>
                      ✓ {t('ai.geminiKeyStored')}
                    </p>
                  )}
                  {geminiValid === true && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-success)' }}>
                      ✓ {t('ai.geminiKeyValid')}
                    </p>
                  )}
                  {geminiValid === false && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-error)' }}>
                      ✗ {t('ai.geminiKeyInvalid')}
                    </p>
                  )}
                </div>
                <div className="sv-form-group">
                  <label htmlFor="gemini-model" className="sv-label">
                    {t('ai.geminiModel')}
                  </label>
                  <input
                    id="gemini-model"
                    type="text"
                    className="sv-input"
                    style={{ maxWidth: 240 }}
                    value={geminiModel}
                    onChange={(e) => setGeminiModel(e.target.value)}
                    placeholder="gemini-2.0-flash"
                  />
                </div>
              </>
            )}

            {/* Custom endpoint settings */}
            {aiBackend === 'custom' && (
              <>
                <div className="sv-form-group">
                  <label htmlFor="custom-url" className="sv-label">
                    {t('ai.customUrl')}
                  </label>
                  <input
                    id="custom-url"
                    type="url"
                    className="sv-input"
                    value={customUrl}
                    onChange={(e) => setCustomUrl(e.target.value)}
                    placeholder="http://localhost:8080/v1"
                  />
                </div>
                <div className="sv-form-group">
                  <label htmlFor="custom-key" className="sv-label">
                    {t('ai.customKey')}
                  </label>
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                    <input
                      id="custom-key"
                      type="password"
                      className="sv-input"
                      style={{ maxWidth: 340 }}
                      value={customKey}
                      onChange={(e) => {
                        setCustomKey(e.target.value);
                        setCustomValid(null);
                      }}
                      placeholder={customKeySet ? '••••••••••••••••' : '…'}
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="sv-btn sv-btn--secondary"
                      onClick={() =>
                        void makeTestHandler(
                          'custom',
                          customKey,
                          customModel,
                          setCustomTesting,
                          setCustomValid,
                        )()
                      }
                      disabled={customTesting || !customUrl.trim()}
                    >
                      {customTesting ? t('ai.customTesting') : t('ai.customTest')}
                    </button>
                  </div>
                  {customKeySet && !customKey && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-success)' }}>
                      ✓ {t('ai.customKeyStored')}
                    </p>
                  )}
                  {customValid === true && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-success)' }}>
                      ✓ {t('ai.customKeyValid')}
                    </p>
                  )}
                  {customValid === false && (
                    <p className="sv-help-text" style={{ color: 'var(--sv-status-error)' }}>
                      ✗ {t('ai.customKeyInvalid')}
                    </p>
                  )}
                </div>
                <div className="sv-form-group">
                  <label htmlFor="custom-model" className="sv-label">
                    {t('ai.customModel')}
                  </label>
                  <input
                    id="custom-model"
                    type="text"
                    className="sv-input"
                    style={{ maxWidth: 240 }}
                    value={customModel}
                    onChange={(e) => setCustomModel(e.target.value)}
                  />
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

        {/* ── Pipeline ──────────────────────────────────────────── */}
        {/* ── Folders & access ─────────────────────────────────── */}
        {activeSection === 'paths' && <AllowedRootsSettings />}

        {activeSection === 'pipeline' && (
          <div className="sv-settings__section" data-testid="settings-pipeline">
            <h3 className="sv-settings__section-title">{t('settings.pipelineSection')}</h3>

            <div className="sv-settings__field">
              {}
              <label className="sv-settings__toggle-row">
                <input
                  type="checkbox"
                  aria-label={t('settings.showAdvancedTriggers')}
                  checked={pipelineSettings.showAdvancedTriggers}
                  onChange={(e) => pipelineSettings.setShowAdvancedTriggers(e.target.checked)}
                />
                <span>
                  <strong>{t('settings.showAdvancedTriggers')}</strong>
                  <br />
                  <span className="sv-text-muted">{t('settings.showAdvancedTriggersDesc')}</span>
                </span>
              </label>
            </div>

            <div className="sv-settings__field">
              {}
              <label className="sv-settings__toggle-row">
                <input
                  type="checkbox"
                  aria-label={t('settings.showAdvancedActions')}
                  checked={pipelineSettings.showAdvancedActions}
                  onChange={(e) => pipelineSettings.setShowAdvancedActions(e.target.checked)}
                />
                <span>
                  <strong>{t('settings.showAdvancedActions')}</strong>
                  <br />
                  <span className="sv-text-muted">{t('settings.showAdvancedActionsDesc')}</span>
                </span>
              </label>
            </div>
          </div>
        )}

        {/* ── Backup & Restore ──────────────────────────────────── */}
        {activeSection === 'backup' && (
          <div className="sv-section-card" data-testid="settings-backup-section">
            <h3 className="sv-section-card__title">{t('settings.backup.title')}</h3>
            <p className="sv-help-text">{t('settings.backup.description')}</p>

            <div className="sv-form-group">
              <button
                type="button"
                className="sv-btn sv-btn--primary"
                disabled={backupBusy}
                data-testid="backup-create-btn"
                onClick={() => void handleCreateBackup()}
              >
                {t('settings.backup.createBtn')}
              </button>
            </div>

            <h4>{t('settings.backup.listTitle')}</h4>
            {backups.length === 0 ? (
              <p className="sv-help-text" data-testid="backup-empty">
                {t('settings.backup.empty')}
              </p>
            ) : (
              <ul data-testid="backup-list">
                {backups.map((b) => (
                  <li key={b.backupDir} className="sv-form-group">
                    <span>
                      {b.createdAt} · {b.manifest?.reason ?? '—'} · {Math.round(b.sizeBytes / 1024)}{' '}
                      KB
                    </span>
                    <button
                      type="button"
                      className="sv-btn sv-btn--secondary"
                      disabled={backupBusy}
                      data-testid="backup-restore-btn"
                      onClick={() => setRestoreConfirm({ source: b.backupDir })}
                    >
                      {t('settings.backup.restoreBtn')}
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {backupMsg && (
              <p className="sv-help-text" data-testid="backup-msg">
                {backupMsg}
              </p>
            )}
            <p className="sv-help-text" data-testid="backup-keyring-note">
              ⚠ {t('settings.backup.keyringNote')}
            </p>
          </div>
        )}

        {/* ── About ────────────────────────────────────────────── */}
        {activeSection === 'about' && (
          <div className="sv-section-card">
            <h3 className="sv-section-card__title">{t('settings.about')}</h3>
            <dl className="sv-about-list">
              <div className="sv-about-list__item">
                <dt>{t('settings.version')}</dt>
                <dd>{appVersion || '…'}</dd>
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

            {/* Buy Me A Coffee support block — opens via shell.openExternal
                (https: allowlisted) instead of loading the official CDN widget,
                which would be blocked by the renderer CSP script-src 'self'. */}
            <div className="sv-bmc-support">
              <h4 className="sv-bmc-support__heading">{t('settings.supportHeading')}</h4>
              <p className="sv-bmc-support__description">{t('settings.supportDescription')}</p>
              <button
                type="button"
                className="sv-bmc-btn"
                aria-label={t('settings.supportButtonAria')}
                onClick={() => {
                  if (window.syncvault?.shell) {
                    void window.syncvault.shell.openExternal('https://buymeacoffee.com/phash');
                  }
                }}
              >
                <span className="sv-bmc-btn__emoji" aria-hidden="true">
                  ☕
                </span>
                <span className="sv-bmc-btn__label">{t('settings.supportButtonLabel')}</span>
              </button>
            </div>
          </div>
        )}
      </Tabs>

      {/* ── Save bar ─────────────────────────────────────────── */}
      {activeSection !== 'about' && activeSection !== 'backup' && (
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
      {/* ── Restore confirm dialog ───────────────────────────── */}
      {restoreConfirm && (
        <ConfirmDialog
          title={t('settings.backup.restoreBtn')}
          message={t('settings.backup.restoreConfirm')}
          confirmLabel={t('settings.backup.restoreBtn')}
          cancelLabel={t('common.cancel')}
          variant="danger"
          onConfirm={() => void handleRestoreConfirmed(restoreConfirm.source)}
          onCancel={() => setRestoreConfirm(null)}
        />
      )}
    </section>
  );
}
