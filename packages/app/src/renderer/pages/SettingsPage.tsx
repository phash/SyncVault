// ---------------------------------------------------------------------------
// SyncVault — Settings Page (Redesigned with Tabs)
// ---------------------------------------------------------------------------

import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ServiceApiError, useServiceApi } from '../hooks/useServiceApi.js';
import { ANNOUNCE_INTERVAL_MS, useThrottledText } from '../components/WorkflowLiveStatus.js';
import { isUncPath } from '../utils/folders.js';
import { formatBytes } from '../utils/format.js';
import { grantFolder } from '../hooks/folder-access.js';
import type {
  BackupListItem,
  EmailConfigInput,
  EmailNotificationMode,
} from '../hooks/useServiceApi.js';
import { useWebSocketStatus } from '../hooks/useWebSocket.js';
import { useServiceLink, type ServiceLink } from '../hooks/useServiceLink.js';
import { runsUnattended } from '../utils/trigger-utils.js';
import {
  HARDENING_CHANGED_EVENT,
  reopenHardeningPanel,
} from '../components/hardening-dismissal.js';
import { applyTheme, isThemeSetting } from '../utils/theme.js';
import { rememberedUiSettings, rememberUiSettings } from '../startup-settings.js';
import { SUPPORTED_LANGUAGES } from '../i18n/index.js';
import { usePipelineSettings } from '../hooks/usePipelineSettings.js';
import { NavigationContext, useUnsavedWork } from '../context/NavigationContext.js';
import { PROJECT_REPO_URL, PROJECT_WEBSITE_URL } from '../../shared/project-links.js';
import { Tabs } from '../components/ui/Tabs.js';
import type { TabItem } from '../components/ui/Tabs.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { ErrorReportDialog } from '../components/ErrorReportDialog.js';
import {
  HistoryRetentionCard,
  isHistoryRetentionDays,
} from '../components/HistoryRetentionCard.js';
import { DEFAULT_HISTORY_RETENTION_DAYS, HISTORY_RETENTION_DAYS_KEY } from '@syncvault/core';
import { AllowedRootsSettings } from '../components/AllowedRootsSettings.js';
import { BackupStagingSettings } from '../components/BackupStagingSettings.js';
import { NetworkSharesSettings } from '../components/NetworkSharesSettings.js';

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

/**
 * Tabs whose fields the sticky save bar writes. The others save on their own
 * (AI card, folder access, pipeline toggles) or have nothing to save — the bar
 * there reported "saved" for changes it never made (review 2026-11-12 #76).
 */
const SAVE_BAR_SECTIONS: ReadonlySet<SettingsSection> = new Set([
  'general',
  'service',
  'notifications',
]);

/** #77: what the service tab shows for each link in Windows Service mode. */
const LINK_BADGE: Readonly<
  Record<ServiceLink, { tone: ServiceStatus; icon: string; key: string }>
> = {
  embedded: { tone: 'running', icon: '\u2713', key: 'settings.serviceRunning' },
  paired: { tone: 'running', icon: '\u2713', key: 'settings.serviceLinkPaired' },
  'needs-pairing': { tone: 'stopped', icon: '\u26A0', key: 'settings.serviceLinkNeedsPairing' },
  unreachable: { tone: 'error', icon: '\u2717', key: 'settings.serviceLinkUnreachable' },
  foreign: { tone: 'error', icon: '\u2717', key: 'settings.serviceLinkForeign' },
};

/**
 * Why the service refused a custom AI endpoint (`assertSafeExternalUrl`
 * codes) → the text that says so (review 2026-11-12 #200).
 */
const AI_URL_REFUSAL_KEYS: Readonly<Record<string, string>> = {
  INSECURE_PROTOCOL: 'ai.urlInsecure',
  PRIVATE_ADDRESS_BLOCKED: 'ai.urlPrivate',
  DNS_RESOLUTION_FAILED: 'ai.urlDnsFailed',
  INVALID_URL: 'ai.urlInvalid',
};

/** The i18n key for a refused custom endpoint, if `err` is one. */
function aiUrlRefusalKey(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return AI_URL_REFUSAL_KEYS[err.code];
  }
  return undefined;
}
type ServiceStatus = 'running' | 'stopped' | 'error' | 'unknown';

/**
 * Review 2026-11-12 #138: Ollama's own status ('pulling 8eeb52dfb3bb', …) as
 * a translated phase.
 */
function pullPhaseKey(status: string): string {
  if (status === 'pulling manifest') return 'ai.pullPhase.manifest';
  if (status.startsWith('verifying')) return 'ai.pullPhase.verifying';
  if (status === 'writing manifest' || status === 'success') return 'ai.pullPhase.finishing';
  return 'ai.pullPhase.downloading';
}

/** APP-13: Ollama pull progress poll — the global API limit is 100/min. */
const PULL_POLL_INTERVAL_MS = 2_000;

/** nodemailer codes for "the SMTP server did not answer" (no route, timeout, DNS). */
// ESOCKET is left out on purpose: it also carries TLS certificate errors,
// whose own text says more than "not reachable".
const SMTP_UNREACHABLE_CODES: ReadonlySet<string> = new Set(['ETIMEDOUT', 'ECONNECTION', 'EDNS']);

/** True when a service error says a stored secret must be re-entered. */
function isSecretRequired(err: unknown): boolean {
  return err instanceof Error && err.message.includes('SECRET_REQUIRED');
}

/** HTTP status carried by a `ServiceApiError`, if any. */
function httpStatus(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'status' in err && typeof err.status === 'number') {
    return err.status;
  }
  return undefined;
}

type EmailTestState =
  | { state: 'idle' }
  | { state: 'sending' }
  | { state: 'ok' }
  | { state: 'failed'; error: string };

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** The e-mail fields compared to what is stored (#50). */
function emailFieldsKey(fields: {
  host: string;
  port: string;
  user: string;
  from: string;
  recipient: string;
  auth: boolean;
  mode: string;
}): string {
  return JSON.stringify([
    fields.host.trim(),
    fields.port.trim(),
    fields.user.trim(),
    fields.from.trim(),
    fields.recipient.trim(),
    fields.auth,
    fields.mode,
  ]);
}

export function SettingsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation();
  const api = useServiceApi();
  const pipelineSettings = usePipelineSettings();
  /**
   * F3 / F6: linked to the Windows Service. The app's own database is then
   * not the one in use (restore would change nothing real), and relaunching
   * the app stops no sync (no "syncs will end" confirmation).
   */
  const serviceLink = useServiceLink();
  const serviceMode = serviceLink !== null && serviceLink !== 'embedded';
  /**
   * True while any sync job or Sicherung is running (APP-3, APP-22). Read from
   * the status context, so Settings re-renders only when it flips, not on
   * every progress frame (Review 2026-11-12 #24).
   */
  const { anyRunActive: jobsRunning } = useWebSocketStatus();
  const { setUnsavedWork } = useUnsavedWork();

  // WP8: the embedded-mode notice opens Settings on the Dienst tab. Read from
  // the context (not useNavigation): Settings also renders outside a provider.
  const { params: navParams } = useContext(NavigationContext);
  const requestedSection = navParams['section'];
  const [activeSection, setActiveSection] = useState<SettingsSection>(
    requestedSection === 'service' ? 'service' : requestedSection === 'paths' ? 'paths' : 'general',
  );
  /** WP10 10c: a share root handed to the Netzwerkfreigaben form (prefill). */
  const [shareRoot, setShareRoot] = useState<string | null>(null);
  /** Bumped when a share is added or removed: its root joins the allowlist. */
  const [rootsVersion, setRootsVersion] = useState(0);
  // A new navigation (new params object) while Settings stays mounted:
  // adjusted during render, not in an effect.
  const [seenNavParams, setSeenNavParams] = useState(navParams);
  if (seenNavParams !== navParams) {
    setSeenNavParams(navParams);
    if (requestedSection === 'service') setActiveSection('service');
    if (requestedSection === 'paths') setActiveSection('paths');
  }
  /** WP8: embedded mode on Windows — say how the service is set up. */
  const [installOffer, setInstallOffer] = useState<{ cli: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  /**
   * APP-16: Save stays disabled until the settings were really loaded. A
   * failed load used to fall through to the defaults, and Save then wrote
   * them back — including `setAutostart(false)` on the OS login item.
   */
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState(false);
  const [appVersion, setAppVersion] = useState<string>('');
  const [reportOpen, setReportOpen] = useState(false);

  // Settings values
  const [language, setLanguage] = useState<string>(i18n.language);
  const [theme, setTheme] = useState<Theme>('system');
  // Review 2026-11-12 #54 (owner decision): linked to the Windows service,
  // language and theme are this user's own (never the shared DB's), and the
  // mails have their own service-wide language.
  const perUserRef = useRef(false);
  const [emailLanguage, setEmailLanguage] = useState('de');
  /** The mail language as loaded or last saved — written only when changed. */
  const savedEmailLanguageRef = useRef('de');
  /** #54: whether a mail language is stored; without one mails follow `language`. */
  const emailLanguageStoredRef = useRef(false);
  /** The e-mail fields as stored — the switch-off route stores none of them. */
  const storedEmailFieldsRef = useRef('');
  const [serviceStatus, setServiceStatus] = useState<ServiceStatus>('unknown');
  const [autostart, setAutostart] = useState(false);
  const [startInTray, setStartInTray] = useState(true);
  // Review 2026-11-12 #49: "Verlauf aufbewahren" is saved by the bar.
  const [historyDays, setHistoryDays] = useState(String(DEFAULT_HISTORY_RETENTION_DAYS));
  const [historyInvalid, setHistoryInvalid] = useState(false);
  const historyInputRef = useRef<HTMLInputElement>(null);
  // APP-9: e-mail notifications go through `GET/PUT /api/settings/email`.
  // The password field is write-only: the stored secret is never sent to the
  // renderer, the field only says whether one is stored.
  const [enableEmail, setEnableEmail] = useState(false);
  /** Which runs are mailed; `failures` is the service default. */
  const [emailMode, setEmailMode] = useState<EmailNotificationMode>('failures');
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpUser, setSmtpUser] = useState('');
  const [smtpPassword, setSmtpPassword] = useState('');
  const [smtpPassStored, setSmtpPassStored] = useState(false);
  const [emailRecipient, setEmailRecipient] = useState('');
  /** Fields the PUT must send back unchanged. */
  const [emailExtra, setEmailExtra] = useState<{ smtp_secure?: boolean }>({});
  /**
   * The STORED From address only (#74): the service fills a missing one with
   * the SMTP user, and sending that back stored it for good. Empty = the
   * user is the sender. The route clears a From the PUT leaves out.
   */
  const [smtpFrom, setSmtpFrom] = useState('');
  /** `false`: an internal relay that takes mail without login (#75). */
  const [smtpAuth, setSmtpAuth] = useState(true);
  /** Login is on and no password is stored, e.g. after a restore (#72). */
  const [smtpPassMissing, setSmtpPassMissing] = useState(false);
  const [emailDirty, setEmailDirty] = useState(false);
  const [emailLoadFailed, setEmailLoadFailed] = useState(false);
  const [emailTest, setEmailTest] = useState<EmailTestState>({ state: 'idle' });
  const [restartConfirm, setRestartConfirm] = useState(false);
  // Review 2026-11-12 #152: a downloaded update is installed by the restart
  // (and by any quit) — the version it installs, or null.
  const [updateReady, setUpdateReady] = useState<string | null>(null);
  useEffect(() => {
    const update = window.syncvault?.update;
    if (!update) return undefined;
    let alive = true;
    update.getStatus?.().then(
      (s) => {
        if (alive && s.kind === 'ready') setUpdateReady(s.version ?? '');
      },
      () => undefined,
    );
    const off = update.onDownloaded?.((info) => setUpdateReady(info.version));
    return (): void => {
      alive = false;
      off?.();
    };
  }, []);
  /** #79: the service still runs as LocalSystem and can be hardened. */
  const [hardeningOffered, setHardeningOffered] = useState(false);
  /** What the OS login item was when loaded or last saved (#78). */
  const osAutostartRef = useRef(false);
  /**
   * #78: turning the login item off in embedded mode stops the jobs that run
   * by themselves. The names to warn about, `[]` when they could not be read;
   * null while no warning is open.
   */
  const [autostartOffNames, setAutostartOffNames] = useState<string[] | null>(null);
  const pullTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  /** SECRET_REQUIRED → focus the secret the user has to type again. */
  const [focusRequest, setFocusRequest] = useState<{ id: string; n: number } | null>(null);
  const [aiSaveError, setAiSaveError] = useState<string | null>(null);
  /** The AI card's own "saved" line; cleared by the next edit (#76). */
  const [aiSaved, setAiSaved] = useState(false);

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
  // #138: what the screen reader hears — a phase and percent, at most every
  // ANNOUNCE_INTERVAL_MS (the poll runs every 2 s).
  const pullText = ollamaPulling
    ? `${t('liveCard.percent', { percent: pullPercent })} — ${t(pullPhaseKey(pullStatus))}`
    : '';
  const pullAnnouncement = useThrottledText(pullText, ANNOUNCE_INTERVAL_MS);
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
  /** i18n key of the reason the service refused the custom URL (#200). */
  const [customUrlRefusal, setCustomUrlRefusal] = useState<string | null>(null);

  // #184: what the page shows against what is stored. The bar's general
  // values and the AI card each compare against the last loaded or saved
  // state; the mail form has its own dirty flag.
  const generalValues = JSON.stringify([
    language,
    theme,
    autostart,
    startInTray,
    historyDays,
    emailLanguage,
  ]);
  const aiValues = JSON.stringify([
    aiBackend,
    ollamaModel,
    anthropicKey,
    anthropicModel,
    openaiKey,
    openaiModel,
    mistralKey,
    mistralModel,
    geminiKey,
    geminiModel,
    customUrl,
    customKey,
    customModel,
  ]);
  const [baseline, setBaseline] = useState<{ general: string; ai: string } | null>(null);
  /** Set when a load finished: the next render's values are the stored ones. */
  const captureBaselineRef = useRef(false);

  // Backup state
  const [backups, setBackups] = useState<BackupListItem[]>([]);
  const [backupMsg, setBackupMsg] = useState<string>('');
  const [backupBusy, setBackupBusy] = useState(false);
  /** #157: the export folder the service still needs a grant for. */
  const [exportGrantDir, setExportGrantDir] = useState<string | null>(null);
  /** A restore needs the user to read a notice before the app reloads. */
  const [reloadPending, setReloadPending] = useState(false);
  const [restoreConfirm, setRestoreConfirm] = useState<{
    source: string;
  } | null>(null);
  /** #151: the snapshot the user asked to delete, awaiting the confirm. */
  const [deleteConfirm, setDeleteConfirm] = useState<BackupListItem | null>(null);

  // -- Load -----------------------------------------------------------------

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const settings = await api.fetchSettings();
      const link = await Promise.resolve(window.syncvault?.service?.getLink?.()).catch(
        () => undefined,
      );
      perUserRef.current = link !== undefined && link !== 'embedded';
      if (perUserRef.current) {
        // #54: this user's own choice; the service DB's is another user's.
        let storage: Storage | null = null;
        try {
          storage = window.localStorage;
        } catch {
          storage = null;
        }
        const mine = rememberedUiSettings(storage, navigator.language);
        setLanguage(mine.language);
        setTheme(mine.theme);
      } else {
        if (settings['language']) {
          setLanguage(settings['language']);
          if (settings['language'] !== i18n.language) {
            await i18n.changeLanguage(settings['language']);
          }
        }
        const storedTheme = settings['theme'];
        if (isThemeSetting(storedTheme)) {
          setTheme(storedTheme);
          // Like the language above: what is stored is what the window
          // shows, also when the load at start missed it.
          applyTheme(storedTheme);
        }
      }
      // #54: until a mail language is chosen, the mails follow `language`.
      const mailLanguage = settings['email_language'] || settings['language'] || 'de';
      const shownMailLanguage = (SUPPORTED_LANGUAGES as readonly string[]).includes(mailLanguage)
        ? mailLanguage
        : 'de';
      setEmailLanguage(shownMailLanguage);
      savedEmailLanguageRef.current = shownMailLanguage;
      emailLanguageStoredRef.current = Boolean(settings['email_language']);
      // Read autostart state from the OS (authoritative) rather than from the
      // DB — the user may have toggled the login item via Windows Task Manager.
      if (window.syncvault?.app?.getAutostart) {
        const osAutostart = await window.syncvault.app.getAutostart();
        setAutostart(osAutostart);
        osAutostartRef.current = osAutostart;
      } else if (settings['autostart']) {
        setAutostart(settings['autostart'] === 'true');
        osAutostartRef.current = settings['autostart'] === 'true';
      }
      if (window.syncvault?.app?.getStartInTray) {
        setStartInTray(await window.syncvault.app.getStartInTray());
      }
      const storedHistory = settings[HISTORY_RETENTION_DAYS_KEY]?.trim();
      setHistoryDays(
        storedHistory !== undefined && isHistoryRetentionDays(storedHistory)
          ? storedHistory
          : String(DEFAULT_HISTORY_RETENTION_DAYS),
      );
      setHistoryInvalid(false);
      // APP-9: dedicated route; a failure here must not block the rest of
      // the page — the e-mail form is simply locked.
      try {
        const email = await api.fetchEmailConfig();
        setEmailLoadFailed(false);
        if (email && typeof email === 'object') {
          setEnableEmail(email.enabled === true);
          setEmailMode(email.mode === 'all' ? 'all' : 'failures');
          setSmtpHost(email.smtp_host ?? '');
          if (typeof email.smtp_port === 'number') setSmtpPort(String(email.smtp_port));
          setSmtpUser(email.smtp_user ?? '');
          setSmtpPassStored(typeof email.smtp_pass === 'string' && email.smtp_pass.length > 0);
          setSmtpPassMissing(email.passwordMissing === true);
          setSmtpAuth(email.smtp_auth !== false);
          setSmtpFrom(email.smtp_from_stored === true ? (email.smtp_from ?? '') : '');
          setEmailRecipient(email.notification_email ?? '');
          storedEmailFieldsRef.current = emailFieldsKey({
            host: email.smtp_host ?? '',
            // The field keeps its default when nothing is stored.
            port: typeof email.smtp_port === 'number' ? String(email.smtp_port) : '587',
            user: email.smtp_user ?? '',
            from: email.smtp_from_stored === true ? (email.smtp_from ?? '') : '',
            recipient: email.notification_email ?? '',
            auth: email.smtp_auth !== false,
            mode: email.mode === 'all' ? 'all' : 'failures',
          });
          setEmailExtra(
            typeof email.smtp_secure === 'boolean' ? { smtp_secure: email.smtp_secure } : {},
          );
        }
        setSmtpPassword('');
        setEmailDirty(false);
      } catch {
        setEmailLoadFailed(true);
      }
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
      captureBaselineRef.current = true;
      setLoaded(true);
    } catch {
      // APP-16: NOT "use defaults" — saving those would overwrite the real
      // settings. Show the error, keep Save disabled, offer a retry.
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (focusRequest) document.getElementById(focusRequest.id)?.focus();
  }, [focusRequest]);

  useEffect(() => {
    if (!loaded || !captureBaselineRef.current) return;
    captureBaselineRef.current = false;
    setBaseline({ general: generalValues, ai: aiValues });
  }, [loaded, generalValues, aiValues]);

  const isDirty =
    loaded &&
    baseline !== null &&
    (emailDirty || generalValues !== baseline.general || aiValues !== baseline.ai);
  useEffect(() => {
    setUnsavedWork(isDirty ? t('settings.discardConfirm') : null);
  }, [isDirty, setUnsavedWork, t]);
  useEffect(() => (): void => setUnsavedWork(null), [setUnsavedWork]);

  // #76: a "saved" line is about the values it saved — any edit ends it.
  useEffect(() => {
    setAiSaved(false);
  }, [
    aiBackend,
    ollamaModel,
    anthropicKey,
    anthropicModel,
    openaiKey,
    openaiModel,
    mistralKey,
    mistralModel,
    geminiKey,
    geminiModel,
    customUrl,
    customKey,
    customModel,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pullTimerRef.current !== null) clearTimeout(pullTimerRef.current);
    };
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  // #79: after "Später" the hardening notice is reachable from here again.
  // Review 2026-11-12 #15: only the offer is asked for (one /health call in
  // main) — the full status runs a PowerShell probe per job folder. #155:
  // asked again on every link change and when the panel finished a switch.
  useEffect(() => {
    if (!serviceMode) {
      setHardeningOffered(false);
      return;
    }
    let alive = true;
    let seq = 0;
    const ask = (): void => {
      const mine = ++seq;
      void (window.syncvault?.service?.getHardeningOffer?.() ?? Promise.resolve(false))
        .then((offer) => {
          if (alive && mine === seq) setHardeningOffered(offer === true);
        })
        .catch(() => {
          if (alive && mine === seq) setHardeningOffered(false);
        });
    };
    ask();
    window.addEventListener(HARDENING_CHANGED_EVENT, ask);
    return (): void => {
      alive = false;
      window.removeEventListener(HARDENING_CHANGED_EVENT, ask);
    };
  }, [serviceMode, serviceLink]);

  useEffect(() => {
    let alive = true;
    void (window.syncvault?.service?.getInstallOffer?.() ?? Promise.resolve(null))
      .then((offer) => {
        if (alive) setInstallOffer(offer?.available === true ? { cli: offer.cli } : null);
      })
      .catch(() => undefined);
    return (): void => {
      alive = false;
    };
  }, []);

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

  /** Mark the e-mail form edited (it is only PUT when something changed). */
  const editEmail =
    <T,>(setter: (v: T) => void) =>
    (v: T): void => {
      setter(v);
      setEmailDirty(true);
      setEmailTest({ state: 'idle' });
    };

  /**
   * APP-9: save the e-mail config through its own route. Returns an error
   * message for the user, or null on success / nothing to do.
   */
  const saveEmail = useCallback(async (): Promise<string | null> => {
    if (!emailDirty) return null;
    const host = smtpHost.trim();
    const user = smtpUser.trim();
    const from = smtpFrom.trim();
    const recipient = emailRecipient.trim();
    const port = Number(smtpPort);
    // Nothing configured and the switch is off → nothing to store.
    if (!enableEmail && !host && !user && !from && !recipient && !smtpPassStored) {
      setEmailDirty(false);
      return null;
    }
    const portOk = Number.isInteger(port) && port >= 1 && port <= 65535;
    const complete = smtpAuth
      ? Boolean(host && user && recipient && portOk && (smtpPassStored || smtpPassword))
      : Boolean(host && recipient && from && portOk);
    // Review 2026-11-12 #50: switching mails OFF never demands the (hidden)
    // fields — a restore drops the password, and Save stayed refused. An
    // incomplete config is only switched off; the stored fields stay.
    if (!enableEmail && !complete) {
      try {
        await api.disableEmail();
      } catch {
        return t('settings.emailSaveError');
      }
      // Only the switch is stored. Fields the user edited stay unsaved (and
      // dirty) — never a "gespeichert" over input that was dropped.
      const edited =
        emailFieldsKey({
          host,
          port: smtpPort.trim(),
          user,
          from,
          recipient,
          auth: smtpAuth,
          mode: emailMode,
        }) !== storedEmailFieldsRef.current || smtpPassword !== '';
      if (edited) return t('settings.emailOffFieldsNotSaved');
      setEmailDirty(false);
      return null;
    }
    if (!smtpAuth) {
      // #75: a relay without login sends From a named address.
      if (!complete) return t('settings.emailIncompleteRelay');
    } else if (!complete) {
      return t('settings.emailIncomplete');
    }
    const common = {
      smtp_host: host,
      smtp_port: port,
      notification_email: recipient,
      enabled: enableEmail,
      mode: emailMode,
      ...emailExtra,
    };
    const body: EmailConfigInput = smtpAuth
      ? {
          ...common,
          smtp_user: user,
          ...(from ? { smtp_from: from } : {}),
          ...(smtpPassword ? { smtp_pass: smtpPassword } : {}),
        }
      : { ...common, smtp_auth: false, smtp_from: from };
    try {
      await api.saveEmailConfig(body);
    } catch (err) {
      const text = err instanceof Error ? err.message : '';
      if (text.includes('SECRET_REQUIRED')) {
        setActiveSection('notifications');
        setFocusRequest((prev) => ({ id: 'smtp-password', n: (prev?.n ?? 0) + 1 }));
        return t('settings.smtpPasswordRequired');
      }
      return t('settings.emailSaveError');
    }
    if (!smtpAuth) {
      // The route drops a stored login when it is switched off.
      setSmtpPassStored(false);
      setSmtpPassMissing(false);
    } else if (smtpPassword) {
      setSmtpPassStored(true);
      setSmtpPassMissing(false);
    }
    setSmtpPassword('');
    setEmailDirty(false);
    return null;
  }, [
    api,
    emailDirty,
    enableEmail,
    emailMode,
    smtpHost,
    smtpPort,
    smtpUser,
    smtpFrom,
    smtpAuth,
    smtpPassword,
    smtpPassStored,
    emailRecipient,
    emailExtra,
    t,
  ]);

  /**
   * #78: names of the enabled jobs and workflows that start by themselves
   * (schedule, folder watch, system start); null when they could not be read.
   */
  const unattendedOwnerNames = useCallback(async (): Promise<string[] | null> => {
    try {
      const [jobs, workflows] = await Promise.all([api.fetchJobs(), api.fetchWorkflows()]);
      return [...jobs, ...workflows]
        .filter((owner) => owner.enabled && runsUnattended(owner.triggers))
        .map((owner) => owner.name);
    } catch {
      return null;
    }
  }, [api]);

  const handleSave = useCallback(
    async (opts?: { autostartOffConfirmed?: boolean }) => {
      if (!loaded) return;
      // #78: in embedded mode the login item is what starts the scheduler —
      // say which jobs stop running by themselves before removing it.
      if (
        !serviceMode &&
        osAutostartRef.current &&
        !autostart &&
        opts?.autostartOffConfirmed !== true
      ) {
        const names = await unattendedOwnerNames();
        if (names === null || names.length > 0) {
          setAutostartOffNames(names ?? []);
          return;
        }
      }
      // #49: an invalid retention stops the whole save — nothing is written.
      const history = historyDays.trim();
      if (!isHistoryRetentionDays(history)) {
        setHistoryInvalid(true);
        // The bar shows on other tabs too, where the field is not mounted:
        // go back to it, focus it once rendered, and say why in the bar.
        setActiveSection('general');
        setFocusRequest((prev) => ({ id: 'settings-history-days', n: (prev?.n ?? 0) + 1 }));
        setSaveMessage(t('settings.history.invalid'));
        setSaveError(true);
        return;
      }
      setHistoryInvalid(false);
      setSaving(true);
      setSaveMessage(null);
      setSaveError(false);
      try {
        // Mail settings are deliberately NOT part of this generic PUT (APP-9).
        // #54: in service mode language and theme stay with this user.
        await api.updateSettings({
          ...(perUserRef.current ? {} : { language, theme }),
          autostart: String(autostart),
          [HISTORY_RETENTION_DAYS_KEY]: history,
        });
        // #54: a mail setting — through the mail route (APP-9), when changed.
        // `shownEmailLanguage` is what the select shows after this save — the
        // saved baseline must hold it, or the page counts as unsaved.
        let shownEmailLanguage = emailLanguage;
        if (emailLanguage !== savedEmailLanguageRef.current) {
          await api.setEmailLanguage(emailLanguage);
          savedEmailLanguageRef.current = emailLanguage;
          emailLanguageStoredRef.current = true;
        } else if (
          !emailLanguageStoredRef.current &&
          !perUserRef.current &&
          (SUPPORTED_LANGUAGES as readonly string[]).includes(language)
        ) {
          // Nothing stored: the mails follow the language just saved — show
          // that, so the select never names a language the mails do not use.
          setEmailLanguage(language);
          savedEmailLanguageRef.current = language;
          shownEmailLanguage = language;
        }
        // Set the OS login item so the app starts when the user signs in.
        if (window.syncvault?.app?.setAutostart) {
          await window.syncvault.app.setAutostart(autostart);
          osAutostartRef.current = autostart;
        }
        if (window.syncvault?.app?.setStartInTray) {
          await window.syncvault.app.setStartInTray(startInTray);
        }
        if (language !== i18n.language) {
          await i18n.changeLanguage(language);
        }
        // APP-17: the theme setting is applied, not just stored.
        applyTheme(theme);
        // The next start shows both before the service answers.
        rememberUiSettings(window.localStorage, { language, theme });
        // #54: the tray and the dialogs follow this user's language.
        void Promise.resolve(window.syncvault?.app?.setUiLanguage?.(language)).catch(
          () => undefined,
        );
        const savedGeneral = JSON.stringify([
          language,
          theme,
          autostart,
          startInTray,
          historyDays,
          shownEmailLanguage,
        ]);
        setBaseline((prev) => (prev === null ? prev : { ...prev, general: savedGeneral }));
        const emailError = await saveEmail();
        if (emailError) {
          setSaveMessage(emailError);
          setSaveError(true);
        } else {
          setSaveMessage(t('settings.saved'));
          setSaveError(false);
        }
      } catch {
        setSaveMessage(t('settings.saveError'));
        setSaveError(true);
      } finally {
        setSaving(false);
      }
    },
    [
      api,
      loaded,
      language,
      theme,
      autostart,
      startInTray,
      historyDays,
      emailLanguage,
      saveEmail,
      i18n,
      t,
      serviceMode,
      unattendedOwnerNames,
    ],
  );

  const handleTestEmail = useCallback(async () => {
    setEmailTest({ state: 'sending' });
    // Test what the user sees: unsaved edits are saved first.
    const saveErr = await saveEmail();
    if (saveErr) {
      setEmailTest({ state: 'failed', error: saveErr });
      return;
    }
    try {
      const res = await api.testEmail();
      setEmailTest(
        res.success
          ? { state: 'ok' }
          : {
              state: 'failed',
              // Review 2026-11-12 #72: a server that does not answer is named
              // with the next step, not with nodemailer's raw English text.
              // #51: an untrusted certificate or a server without TLS is
              // named with the next step too.
              error:
                res.code && SMTP_UNREACHABLE_CODES.has(res.code)
                  ? t('settings.testEmailUnreachable')
                  : res.code === 'TLS_CERT'
                    ? t('settings.testEmailTlsCert')
                    : res.code === 'TLS_UNAVAILABLE'
                      ? t('settings.testEmailTlsUnavailable')
                      : (res.error ?? t('common.unknown')),
            },
      );
    } catch (err) {
      // The route allows 5 test mails per minute (each opens a real SMTP
      // connection) — say so instead of showing "Too Many Requests".
      setEmailTest({
        state: 'failed',
        error:
          httpStatus(err) === 429
            ? t('settings.testEmailRateLimited')
            : t('common.serviceUnavailable'),
      });
    }
  }, [api, saveEmail, t]);

  // APP-3: a restart drains like a normal quit, but it still ends the
  // running syncs — ask first.
  const doRestart = useCallback(() => {
    setRestartConfirm(false);
    if (window.syncvault?.service?.restart) void window.syncvault.service.restart();
  }, []);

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

  // Review 2026-11-12 #82: "Konfiguration jetzt sichern" writes to the default
  // folder, the one the list below shows. A cancelled folder dialog used to
  // create a backup anyway.
  const handleCreateBackup = useCallback(async () => {
    setBackupBusy(true);
    setBackupMsg(t('settings.backup.creating'));
    try {
      const res = await api.createBackup();
      setBackupMsg(t('settings.backup.created', { dir: res.backupDir }));
      await loadBackups();
    } catch {
      setBackupMsg(t('settings.backup.createError'));
    } finally {
      setBackupBusy(false);
    }
  }, [api, t, loadBackups]);

  /**
   * #82: export into a folder the user picks. The pick is the consent, so a
   * folder outside the allowlist is granted (the service decides membership,
   * never the renderer). Cancel creates nothing.
   */
  const exportBackupTo = useCallback(
    async (dir: string) => {
      setExportGrantDir(null);
      setBackupBusy(true);
      setBackupMsg(t('settings.backup.creating'));
      try {
        let check = await api.checkPath(dir);
        // Review 2026-11-12 #0: the folder's drive did not reply.
        if (check.status === 'unreachable') {
          setBackupMsg(t('simpleJob.access.driveUnreachable'));
          return;
        }
        if (check.status === 'denied') {
          setBackupMsg(t('settings.backup.folderNotAllowed'));
          return;
        }
        if (check.status === 'not-allowed') {
          await grantFolder(api, dir);
          // #157: whether the service may write there shows only once the
          // folder is allowed.
          if (serviceMode) check = await api.checkPath(dir);
        }
        // Review 2026-11-12 #157: the hardened service account cannot write
        // into the user's profile. Said, with the explicit grant, instead of
        // a POST that fails with the generic text.
        if (serviceMode && check.access === 'no-access' && !isUncPath(dir)) {
          setBackupMsg(t('simpleJob.access.serviceNoAccess'));
          setExportGrantDir(dir);
          return;
        }
        const res = await api.createBackup(dir);
        setBackupMsg(t('settings.backup.exported', { dir: res.backupDir }));
      } catch (err) {
        const denied =
          err instanceof ServiceApiError && (err.code === 'EACCES' || err.code === 'EPERM');
        if (denied && serviceMode && !isUncPath(dir)) {
          setBackupMsg(t('simpleJob.access.serviceNoAccess'));
          setExportGrantDir(dir);
        } else {
          setBackupMsg(
            err instanceof ServiceApiError && err.code === 'PATH_POLICY'
              ? t('settings.backup.folderNotAllowed')
              : denied
                ? t('simpleJob.access.noPermission')
                : t('settings.backup.createError'),
          );
        }
      } finally {
        setBackupBusy(false);
      }
    },
    [api, serviceMode, t],
  );

  const handleExportBackup = useCallback(async () => {
    const dir = await window.syncvault?.dialog?.openDirectory?.();
    if (!dir) return;
    await exportBackupTo(dir);
  }, [exportBackupTo]);

  /** #157: the explicit service grant for an export folder, then the export. */
  const handleExportServiceGrant = useCallback(async () => {
    const dir = exportGrantDir;
    if (dir === null) return;
    setBackupBusy(true);
    setBackupMsg(t('simpleJob.access.serviceGranting'));
    let result: { ok: boolean; error?: string } | undefined;
    try {
      result = await window.syncvault?.service?.grant?.([dir]);
    } catch {
      result = undefined;
    } finally {
      setBackupBusy(false);
    }
    if (result?.ok === true) {
      await exportBackupTo(dir);
      return;
    }
    setBackupMsg(
      result?.error === 'cancelled'
        ? t('simpleJob.access.serviceGrantCancelled')
        : result?.error === 'refused'
          ? t('simpleJob.access.serviceGrantRefused')
          : result?.error === 'mapped-drive'
            ? t('simpleJob.access.serviceCannotSeeDrive')
            : t('simpleJob.access.grantError'),
    );
  }, [exportGrantDir, exportBackupTo, t]);

  /** Review 2026-11-12 #151: manual snapshots are never pruned. */
  const handleDeleteBackup = useCallback(
    async (backupDir: string) => {
      setDeleteConfirm(null);
      setBackupBusy(true);
      try {
        await api.deleteBackup(backupDir);
        setBackupMsg(t('settings.backup.deleted'));
      } catch {
        setBackupMsg(t('settings.backup.deleteError'));
      } finally {
        setBackupBusy(false);
        void loadBackups();
      }
    },
    [api, loadBackups, t],
  );

  /** #151: one line per snapshot — local time, what made it, versions, size. */
  const backupLabel = (b: BackupListItem): string => {
    const reason = b.manifest?.reason;
    const what =
      reason === 'manual'
        ? t('settings.backup.reason.manual')
        : reason === 'pre-update'
          ? b.manifest?.targetVersion
            ? t('settings.backup.reason.preUpdateTo', { version: b.manifest.targetVersion })
            : t('settings.backup.reason.preUpdate')
          : reason === 'uninstall'
            ? t('settings.backup.reason.uninstall')
            : t('settings.backup.reason.other');
    const when = Number.isNaN(Date.parse(b.createdAt))
      ? b.createdAt
      : new Date(b.createdAt).toLocaleString(i18n.language);
    const parts = [when, what];
    if (b.manifest?.appVersion) {
      parts.push(t('settings.backup.madeBy', { version: b.manifest.appVersion }));
    }
    parts.push(formatBytes(b.sizeBytes));
    return parts.join(' · ');
  };

  /** #82: an exported backup is not in the list — restore it by folder. */
  const handleRestoreFromFolder = useCallback(async () => {
    const dir = await window.syncvault?.dialog?.openDirectory?.();
    if (dir) setRestoreConfirm({ source: dir });
  }, []);

  const handleRestoreConfirmed = useCallback(
    async (source: string) => {
      setRestoreConfirm(null);
      setBackupBusy(true);
      setBackupMsg(t('settings.backup.restoring'));
      // Review 2026-11-12 #73: a rejected call left the section locked on
      // "Wird wiederhergestellt…" until the page was remounted.
      let res:
        | {
            success: boolean;
            error?: string;
            code?: string;
            trackingLost?: boolean;
            notice?: string;
          }
        | undefined;
      try {
        res = await window.syncvault?.backup?.restore(source);
      } catch {
        res = undefined;
      }
      if (res?.success && res.trackingLost === true && res.notice) {
        // Follow-up of #96: archives made after the snapshot are untracked.
        // A notice that matters is not flashed for 1.5 s: the app reloads
        // when the user says so.
        setBackupMsg(res.notice);
        setReloadPending(true);
      } else if (res?.success) {
        setBackupMsg(t('settings.backup.restored'));
        setTimeout(() => window.location.reload(), 1500);
      } else {
        // APP-22: the main process refuses while jobs run, with a localized
        // message — show it instead of the generic failure.
        // F3: likewise the refusal in Windows Service mode. #73: and a
        // restore taken back because the service could not start on it.
        // #48: main sends a code only together with a localized, path-free
        // text — any coded answer is shown. A code-less one carries a raw
        // error message (possibly a path) and stays behind the generic text.
        setBackupMsg(
          typeof res?.code === 'string' && res.code !== '' && res.error
            ? res.error
            : t('settings.backup.restoreError'),
        );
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
    setAiSaveError(null);
    setAiSaved(false);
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
      setAiSaved(true);
      setBaseline((prev) => (prev === null ? prev : { ...prev, ai: aiValues }));
    } catch (err) {
      // A changed endpoint with a stored key must get the key again — the
      // service refuses to send the old key to a new URL (SECRET_REQUIRED).
      const refusal = aiUrlRefusalKey(err);
      if (isSecretRequired(err)) {
        setAiSaveError(t('ai.keyRequiredAgain'));
        setFocusRequest((prev) => ({ id: 'custom-key', n: (prev?.n ?? 0) + 1 }));
      } else if (refusal) {
        setAiSaveError(t(refusal));
        setFocusRequest((prev) => ({ id: 'custom-url', n: (prev?.n ?? 0) + 1 }));
      } else {
        setAiSaveError(t('settings.saveError'));
      }
    } finally {
      setAiSaving(false);
    }
  };

  const handleTestAnthropicKey = async (): Promise<void> => {
    const key = anthropicKey.trim();
    // #176: an empty field with a stored key tests the stored key.
    if (!key && !anthropicKeySet) return;
    setAnthropicTesting(true);
    setAnthropicKeyValid(null);
    try {
      const result = await api.testProvider({
        provider: 'anthropic',
        apiKey: key || undefined,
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
      // #176: an empty field with a stored key tests the stored key (the
      // service reads it; the custom key only for its stored URL).
      const keyStored = { openai: openaiKeySet, mistral: mistralKeySet, gemini: geminiKeySet };
      if (!apiKey.trim() && provider !== 'custom' && !keyStored[provider]) return;
      if (provider === 'custom' && !customUrl.trim()) return;
      setTesting(true);
      setValid(null);
      if (provider === 'custom') setCustomUrlRefusal(null);
      try {
        const result = await api.testProvider({
          provider,
          apiKey: apiKey.trim() || undefined,
          baseUrl: provider === 'custom' ? customUrl.trim() : undefined,
          model: model || undefined,
        });
        setValid(result.valid);
      } catch (err) {
        setValid(false);
        if (provider === 'custom') setCustomUrlRefusal(aiUrlRefusalKey(err) ?? null);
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
      // Polling loop. APP-13: every 2 s (500 ms blew the global 100/min API
      // limit), cancelled on unmount, and a failed poll is reported instead
      // of silently freezing the progress bar.
      const poll = async (): Promise<void> => {
        pullTimerRef.current = null;
        if (!mountedRef.current) return;
        const prog = await api.getPullStatus(newId).catch(() => null);
        if (!mountedRef.current) return;
        if (!prog) {
          setPullError(t('ai.pullStatusFailed'));
          setPullId(null);
          setOllamaPulling(false);
          return;
        }
        setPullPercent(prog.percent);
        setPullStatus(prog.status);
        if (prog.error) {
          // #138: never Ollama's raw English text; the same next step as the
          // assistant's own download.
          setPullError(`${t('ai.pullFailed')} ${t('ai.ollamaInstallHint')}`);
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
        pullTimerRef.current = setTimeout(() => void poll(), PULL_POLL_INTERVAL_MS);
      };
      void poll();
    } catch (err) {
      // #138: the refusal's raw body (JSON) is never shown.
      setPullError(
        err instanceof ServiceApiError && err.status === 409
          ? t('ai.pullAlreadyRunning')
          : err instanceof ServiceApiError && err.status === 429
            ? t('ai.pullTooMany')
            : `${t('ai.pullFailed')} ${t('ai.ollamaInstallHint')}`,
      );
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

      {/* APP-16: a failed load is shown, never silently replaced by defaults. */}
      {loadError && (
        <div
          className="sv-status-message sv-status-message--error"
          role="alert"
          data-testid="settings-load-error"
          style={{ marginBottom: 'var(--sv-space-4)' }}
        >
          <span aria-hidden="true">✗ </span>
          {t('settings.loadError')}{' '}
          <button
            type="button"
            className="sv-btn sv-btn--secondary sv-btn--sm"
            onClick={() => void loadSettings()}
          >
            {t('common.retry')}
          </button>
        </div>
      )}

      {/* Tabs */}
      <Tabs
        tabs={tabs}
        activeTab={activeSection}
        onTabChange={(key) => setActiveSection(key as SettingsSection)}
        idPrefix="settings"
        label={t('settings.title')}
      >
        {/* ── General ──────────────────────────────────────────── */}
        {activeSection === 'general' && (
          <>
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
            {/* #37: how long finished runs are kept; #49: saved by the bar. */}
            <HistoryRetentionCard
              value={historyDays}
              onChange={(v) => {
                setHistoryDays(v);
                setHistoryInvalid(false);
              }}
              disabled={!loaded}
              invalid={historyInvalid}
              inputRef={historyInputRef}
            />
          </>
        )}

        {/* ── Service ───────────────────────────────────────────── */}
        {activeSection === 'service' && (
          <div className="sv-section-card">
            <h3 className="sv-section-card__title">{t('settings.service')}</h3>

            <div className="sv-form-group">
              <span className="sv-label">{t('settings.serviceStatus')}</span>
              <div style={{ marginTop: 'var(--sv-space-2)' }}>
                {serviceMode && serviceLink !== null ? (
                  // #77: in service mode the link says more than "running" —
                  // a service the app is not paired with also answers.
                  <span
                    className={`sv-service-badge sv-service-badge--${LINK_BADGE[serviceLink].tone}`}
                    role="status"
                    aria-live="polite"
                  >
                    {`${LINK_BADGE[serviceLink].icon} ${t(LINK_BADGE[serviceLink].key)}`}
                  </span>
                ) : (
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
                )}
              </div>
            </div>

            <div className="sv-form-group">
              <span className="sv-label">{t('settings.serviceActions')}</span>
              <div className="sv-btn-group" style={{ marginTop: 'var(--sv-space-2)' }}>
                {/* K2 (audit v0.4.2): in embedded mode the service lives in
                     the Electron main process. Start/Stop without closing the
                     window is meaningless — the window would keep running
                     against a dead backend — so a single Restart relaunches
                     the app (which also recovers from a failed start).
                     #77: in Windows Service mode the same relaunch restarts
                     only the app; the Windows service keeps running, and the
                     button and hint say so. */}
                <button
                  type="button"
                  className="sv-btn sv-btn--secondary"
                  aria-describedby="settings-restart-hint"
                  onClick={() => {
                    if (jobsRunning && !serviceMode) setRestartConfirm(true);
                    else doRestart();
                  }}
                >
                  {updateReady !== null
                    ? t('settings.restartAndInstallUpdate')
                    : serviceMode
                      ? t('settings.restartApp')
                      : t('settings.restartService')}
                </button>
              </div>
              <p id="settings-restart-hint" className="sv-help-text">
                {updateReady !== null
                  ? t('settings.restartInstallsUpdateHint', { version: updateReady })
                  : serviceMode
                    ? t('settings.restartAppServiceModeHint')
                    : t('settings.restartServiceHint')}
              </p>
              {hardeningOffered && (
                <>
                  <div className="sv-btn-group" style={{ marginTop: 'var(--sv-space-2)' }}>
                    <button
                      type="button"
                      className="sv-btn sv-btn--secondary"
                      aria-describedby="settings-harden-hint"
                      onClick={reopenHardeningPanel}
                    >
                      {t('settings.hardenService')}
                    </button>
                  </div>
                  <p id="settings-harden-hint" className="sv-help-text">
                    {t('settings.hardenServiceHint')}
                  </p>
                </>
              )}
            </div>

            {serviceLink === 'embedded' && installOffer !== null && (
              // WP8 (field feedback 2026-12 #3): the way to the service. No
              // button: `service install` refuses while this app holds 7432,
              // so it runs from an elevated prompt with the app closed.
              <section
                className="sv-form-group sv-install-service"
                aria-labelledby="settings-install-service-title"
                data-testid="settings-install-service"
              >
                <h4 id="settings-install-service-title" className="sv-label">
                  {t('settings.installService.title')}
                </h4>
                <p className="sv-help-text">{t('settings.installService.explain')}</p>
                <p className="sv-help-text">{t('settings.installService.stepsIntro')}</p>
                <ol className="sv-help-text sv-install-service__steps">
                  <li>{t('settings.installService.stepClose')}</li>
                  <li>{t('settings.installService.stepAdmin')}</li>
                  <li>
                    {t('settings.installService.stepRun')}{' '}
                    <code className="sv-install-service__command">
                      {`"${installOffer.cli ?? 'syncvault.cmd'}" service install --migrate-desktop-jobs`}
                    </code>
                  </li>
                </ol>
                <p className="sv-help-text">{t('settings.installService.after')}</p>
                <p className="sv-help-text">{t('settings.installService.installerHint')}</p>
              </section>
            )}

            <div className="sv-form-group">
              <label className="sv-checkbox-label">
                <input
                  type="checkbox"
                  checked={autostart}
                  aria-describedby={
                    serviceLink === 'embedded'
                      ? 'settings-autostart-hint settings-autostart-embedded-hint'
                      : 'settings-autostart-hint'
                  }
                  onChange={(e) => setAutostart(e.target.checked)}
                />
                <span>{t('settings.autostart')}</span>
              </label>
              <p id="settings-autostart-hint" className="sv-help-text">
                {t('settings.autostartHint')}
              </p>
              {/* #78: a logon item, not a boot item — in embedded mode the
                  schedules run only while the app runs in a session. */}
              {serviceLink === 'embedded' && (
                <p id="settings-autostart-embedded-hint" className="sv-help-text">
                  {t('settings.autostartEmbeddedHint')}
                </p>
              )}
            </div>

            <div className="sv-form-group">
              <label className="sv-checkbox-label">
                <input
                  type="checkbox"
                  checked={startInTray}
                  disabled={!autostart}
                  aria-describedby="settings-start-in-tray-hint"
                  onChange={(e) => setStartInTray(e.target.checked)}
                />
                <span>{t('settings.startInTray')}</span>
              </label>
              <p id="settings-start-in-tray-hint" className="sv-help-text">
                {t('settings.startInTrayHint')}
              </p>
            </div>
          </div>
        )}

        {/* ── Notifications ─────────────────────────────────────── */}
        {activeSection === 'notifications' && (
          <div className="sv-section-card">
            <h3 className="sv-section-card__title">{t('settings.notifications')}</h3>

            {emailLoadFailed && (
              <p className="sv-status-message sv-status-message--warning" role="alert">
                <span aria-hidden="true">⚠ </span>
                {t('settings.emailLoadError')}
              </p>
            )}

            <div className="sv-form-group">
              <label className="sv-checkbox-label">
                <input
                  type="checkbox"
                  checked={enableEmail}
                  disabled={emailLoadFailed}
                  onChange={(e) => editEmail(setEnableEmail)(e.target.checked)}
                />
                <span>{t('settings.enableEmail')}</span>
              </label>
              <p className="sv-help-text">{t('settings.enableEmailHint')}</p>
              {enableEmail && smtpAuth && smtpPassMissing && (
                <p
                  className="sv-status-message sv-status-message--warning"
                  role="alert"
                  data-testid="smtp-password-missing"
                >
                  <span aria-hidden="true">⚠ </span>
                  {t('settings.smtpPasswordMissing')}
                </p>
              )}
            </div>

            {/* #54: one language for the mails, for the whole service. */}
            <div className="sv-form-group">
              <label htmlFor="settings-email-language" className="sv-label">
                {t('settings.emailLanguage')}
              </label>
              <select
                id="settings-email-language"
                className="sv-select"
                style={{ maxWidth: 240 }}
                value={emailLanguage}
                aria-describedby="settings-email-language-hint"
                onChange={(e) => setEmailLanguage(e.target.value)}
              >
                <option value="de">{t('settings.languageDe')}</option>
                <option value="en">{t('settings.languageEn')}</option>
                <option value="it">{t('settings.languageIt')}</option>
                <option value="fr">{t('settings.languageFr')}</option>
                <option value="es">{t('settings.languageEs')}</option>
              </select>
              <p id="settings-email-language-hint" className="sv-help-text">
                {t('settings.emailLanguageHint')}
              </p>
            </div>

            {enableEmail && (
              <div className="sv-form-group">
                <label htmlFor="email-mode" className="sv-label">
                  {t('settings.emailMode')}
                </label>
                <select
                  id="email-mode"
                  className="sv-select"
                  style={{ maxWidth: 360 }}
                  value={emailMode}
                  aria-describedby="email-mode-hint"
                  onChange={(e) =>
                    editEmail(setEmailMode)(e.target.value === 'all' ? 'all' : 'failures')
                  }
                >
                  <option value="failures">{t('settings.emailModeFailures')}</option>
                  <option value="all">{t('settings.emailModeAll')}</option>
                </select>
                <p id="email-mode-hint" className="sv-help-text">
                  {t('settings.emailModeHint')}
                </p>
              </div>
            )}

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
                      onChange={(e) => editEmail(setSmtpHost)(e.target.value)}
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
                      inputMode="numeric"
                      className="sv-input sv-input--narrow"
                      value={smtpPort}
                      onChange={(e) => editEmail(setSmtpPort)(e.target.value)}
                    />
                  </div>
                </div>

                <div className="sv-form-group">
                  <label className="sv-checkbox-label">
                    <input
                      type="checkbox"
                      checked={smtpAuth}
                      aria-describedby="smtp-auth-hint"
                      onChange={(e) => editEmail(setSmtpAuth)(e.target.checked)}
                    />
                    <span>{t('settings.smtpAuth')}</span>
                  </label>
                  <p id="smtp-auth-hint" className="sv-help-text">
                    {t('settings.smtpAuthHint')}
                  </p>
                </div>

                {smtpAuth && (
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
                        onChange={(e) => {
                          // #74: a From that only repeated the old login (the
                          // service used to store its own fallback) follows
                          // the new one instead of staying behind.
                          if (smtpFrom.trim() !== '' && smtpFrom.trim() === smtpUser.trim()) {
                            setSmtpFrom('');
                          }
                          editEmail(setSmtpUser)(e.target.value);
                        }}
                        autoComplete="username"
                      />
                    </div>
                    <div className="sv-form-group sv-form-group--grow">
                      <label htmlFor="smtp-password" className="sv-label">
                        {t('settings.smtpPassword')}
                      </label>
                      {/* APP-9: write-only. The stored secret never reaches the
                        renderer; the field only says that one is stored. */}
                      <input
                        id="smtp-password"
                        type="password"
                        className="sv-input"
                        value={smtpPassword}
                        onChange={(e) => editEmail(setSmtpPassword)(e.target.value)}
                        autoComplete="new-password"
                        placeholder={
                          smtpPassStored ? t('settings.smtpPasswordStoredPlaceholder') : ''
                        }
                        aria-describedby={smtpPassStored ? 'smtp-password-stored' : undefined}
                      />
                      {smtpPassStored && (
                        <p
                          id="smtp-password-stored"
                          className="sv-help-text"
                          data-testid="smtp-password-stored"
                        >
                          {t('settings.smtpPasswordStored')}
                        </p>
                      )}
                    </div>
                  </div>
                )}

                <div className="sv-form-group">
                  <label htmlFor="smtp-from" className="sv-label">
                    {t('settings.smtpFrom')}
                  </label>
                  <input
                    id="smtp-from"
                    type="text"
                    className="sv-input"
                    style={{ maxWidth: 320 }}
                    value={smtpFrom}
                    onChange={(e) => editEmail(setSmtpFrom)(e.target.value)}
                    placeholder={smtpAuth && smtpUser ? smtpUser : 'backup@example.com'}
                    aria-describedby="smtp-from-hint"
                    aria-required={!smtpAuth}
                  />
                  <p id="smtp-from-hint" className="sv-help-text">
                    {smtpAuth ? t('settings.smtpFromHint') : t('settings.smtpFromRequiredHint')}
                  </p>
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
                    onChange={(e) => editEmail(setEmailRecipient)(e.target.value)}
                    placeholder="you@example.com"
                  />
                </div>

                <button
                  type="button"
                  className="sv-btn sv-btn--secondary"
                  onClick={() => void handleTestEmail()}
                  disabled={emailTest.state === 'sending' || !loaded}
                  aria-busy={emailTest.state === 'sending'}
                >
                  {emailTest.state === 'sending'
                    ? t('settings.testEmailSending')
                    : t('settings.testEmail')}
                </button>
                {(emailTest.state === 'ok' || emailTest.state === 'failed') && (
                  <p
                    className={`sv-status-message ${emailTest.state === 'ok' ? 'sv-status-message--success' : 'sv-status-message--error'}`}
                    role="status"
                    data-testid="email-test-result"
                  >
                    <span aria-hidden="true">{emailTest.state === 'ok' ? '✓ ' : '✗ '}</span>
                    {emailTest.state === 'ok'
                      ? t('settings.testEmailSent')
                      : t('settings.testEmailFailed', { error: emailTest.error })}
                  </p>
                )}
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
                      data-testid="ollama-pull-btn"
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
                        aria-label={t('ai.ollamaDownloading')}
                      />
                      <p className="sv-help-text" data-testid="ollama-pull-progress">
                        {pullText}
                      </p>
                    </div>
                  )}
                  <p
                    className="sv-sr-only"
                    role="status"
                    aria-live="polite"
                    data-testid="ollama-pull-live"
                  >
                    {pullAnnouncement}
                  </p>
                  {pullError && (
                    <p
                      className="sv-help-text"
                      role="alert"
                      data-testid="ollama-pull-error"
                      style={{ color: 'var(--sv-status-error)' }}
                    >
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
                      disabled={anthropicTesting || (!anthropicKey.trim() && !anthropicKeySet)}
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
                      disabled={openaiTesting || (!openaiKey.trim() && !openaiKeySet)}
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
                      disabled={mistralTesting || (!mistralKey.trim() && !mistralKeySet)}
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
                      disabled={geminiTesting || (!geminiKey.trim() && !geminiKeySet)}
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
                    onChange={(e) => {
                      setCustomUrl(e.target.value);
                      setCustomValid(null);
                      setCustomUrlRefusal(null);
                    }}
                    placeholder="https://api.example.com/v1"
                    aria-describedby="custom-url-hint"
                  />
                  <p id="custom-url-hint" className="sv-help-text">
                    {t('ai.customUrlHint')}
                  </p>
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
                      ✗ {customUrlRefusal ? t(customUrlRefusal) : t('ai.customKeyInvalid')}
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
              {aiSaved && (
                <p
                  className="sv-status-message sv-status-message--success"
                  role="status"
                  data-testid="ai-save-ok"
                >
                  <span aria-hidden="true">✓ </span>
                  {t('settings.saved')}
                </p>
              )}
              {aiSaveError && (
                <p
                  className="sv-status-message sv-status-message--error"
                  role="alert"
                  data-testid="ai-save-error"
                >
                  <span aria-hidden="true">✗ </span>
                  {aiSaveError}
                </p>
              )}
            </div>
          </div>
        )}

        {/* ── Pipeline ──────────────────────────────────────────── */}
        {/* ── Folders & access ─────────────────────────────────── */}
        {activeSection === 'paths' && (
          <>
            <AllowedRootsSettings key={rootsVersion} onRegisterShare={setShareRoot} />
            <NetworkSharesSettings
              prefillRoot={shareRoot}
              onChanged={() => {
                setShareRoot(null);
                setRootsVersion((v) => v + 1);
              }}
            />
            <BackupStagingSettings />
          </>
        )}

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

            <div className="sv-form-group sv-btn-group">
              <button
                type="button"
                className="sv-btn sv-btn--primary"
                disabled={backupBusy}
                data-testid="backup-create-btn"
                onClick={() => void handleCreateBackup()}
              >
                {t('settings.backup.createBtn')}
              </button>
              <button
                type="button"
                className="sv-btn sv-btn--secondary"
                disabled={backupBusy}
                data-testid="backup-export-btn"
                onClick={() => void handleExportBackup()}
              >
                {t('settings.backup.chooseFolder')}
              </button>
              <button
                type="button"
                className="sv-btn sv-btn--secondary"
                disabled={backupBusy || jobsRunning || serviceMode}
                aria-describedby={
                  serviceMode
                    ? 'backup-restore-service-mode'
                    : jobsRunning
                      ? 'backup-restore-blocked'
                      : undefined
                }
                data-testid="backup-restore-folder-btn"
                onClick={() => void handleRestoreFromFolder()}
              >
                {t('settings.backup.restoreFromFolder')}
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
                    <span>{backupLabel(b)}</span>
                    <button
                      type="button"
                      className="sv-btn sv-btn--secondary"
                      disabled={backupBusy || jobsRunning || serviceMode}
                      aria-describedby={
                        serviceMode
                          ? 'backup-restore-service-mode'
                          : jobsRunning
                            ? 'backup-restore-blocked'
                            : undefined
                      }
                      data-testid="backup-restore-btn"
                      onClick={() => setRestoreConfirm({ source: b.backupDir })}
                    >
                      {t('settings.backup.restoreBtn')}
                    </button>
                    <button
                      type="button"
                      className="sv-btn sv-btn--ghost"
                      disabled={backupBusy}
                      data-testid="backup-delete-btn"
                      aria-label={t('settings.backup.deleteLabel', { name: backupLabel(b) })}
                      onClick={() => setDeleteConfirm(b)}
                    >
                      {t('common.delete')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {/* F3: in service mode the app's own DB is not the one in use. */}
            {serviceMode && (
              <p
                className="sv-help-text"
                id="backup-restore-service-mode"
                role="status"
                data-testid="backup-restore-service-mode"
              >
                ⚠ {t('settings.backup.restoreServiceMode')}
              </p>
            )}
            {/* APP-22: restoring replaces the config DB under a running job. */}
            {jobsRunning && !serviceMode && (
              <p className="sv-help-text" id="backup-restore-blocked" role="status">
                ⚠ {t('settings.backup.restoreBlockedRunning')}
              </p>
            )}

            {backupMsg && (
              <p
                className="sv-help-text"
                data-testid="backup-msg"
                {...(reloadPending ? { role: 'alert' } : {})}
              >
                {backupMsg}
              </p>
            )}
            {exportGrantDir !== null && (
              <button
                type="button"
                className="sv-btn sv-btn--secondary"
                data-testid="backup-export-service-grant"
                disabled={backupBusy}
                onClick={() => void handleExportServiceGrant()}
              >
                {t('simpleJob.access.serviceGrant')}
              </button>
            )}
            {reloadPending && (
              <button
                type="button"
                className="sv-btn sv-btn--primary"
                data-testid="backup-reload-btn"
                onClick={() => window.location.reload()}
              >
                {t('settings.backup.reloadNow')}
              </button>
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
                  <a href={PROJECT_WEBSITE_URL} target="_blank" rel="noopener noreferrer">
                    {new URL(PROJECT_WEBSITE_URL).host}
                  </a>
                </dd>
              </div>
              <div className="sv-about-list__item">
                <dt>{t('settings.repository')}</dt>
                <dd>
                  <a href={PROJECT_REPO_URL} target="_blank" rel="noopener noreferrer">
                    GitHub
                  </a>
                </dd>
              </div>
              <div className="sv-about-list__item">
                <dt>{t('settings.license')}</dt>
                <dd>MIT</dd>
              </div>
            </dl>

            {/* 0.11.2: "Fehler an den Entwickler schicken" next to the version. */}
            <div className="sv-form-group">
              <button
                type="button"
                className="sv-btn sv-btn--secondary"
                data-testid="settings-report-open"
                onClick={() => setReportOpen(true)}
              >
                {t('errorReport.open')}
              </button>
            </div>
            <ErrorReportDialog open={reportOpen} onClose={() => setReportOpen(false)} />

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
      {SAVE_BAR_SECTIONS.has(activeSection) && (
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
            disabled={saving || !loaded}
            aria-busy={saving}
          >
            {saving ? t('common.loading') : t('settings.save')}
          </button>
        </div>
      )}
      {/* ── Restart confirm (APP-3) ──────────────────────────── */}
      {restartConfirm && (
        <ConfirmDialog
          title={
            updateReady !== null
              ? t('settings.restartAndInstallUpdate')
              : t('settings.restartService')
          }
          message={t('settings.restartWhileRunning')}
          confirmLabel={
            updateReady !== null
              ? t('settings.restartAndInstallUpdate')
              : t('settings.restartService')
          }
          cancelLabel={t('common.cancel')}
          variant="danger"
          onConfirm={doRestart}
          onCancel={() => setRestartConfirm(false)}
        />
      )}
      {/* ── Start at sign-in off (#78) ─────────────────────────── */}
      {autostartOffNames !== null && (
        <ConfirmDialog
          title={t('settings.autostartOffTitle')}
          message={
            autostartOffNames.length > 0
              ? t('settings.autostartOffMessage', { names: autostartOffNames.join(', ') })
              : t('settings.autostartOffMessageUnknown')
          }
          confirmLabel={t('settings.autostartOffConfirm')}
          cancelLabel={t('common.cancel')}
          variant="danger"
          onConfirm={() => {
            setAutostartOffNames(null);
            void handleSave({ autostartOffConfirmed: true });
          }}
          onCancel={() => {
            setAutostartOffNames(null);
            setAutostart(true);
          }}
        />
      )}
      {/* ── Delete a snapshot (#151) ──────────────────────────── */}
      {deleteConfirm !== null && (
        <ConfirmDialog
          title={t('settings.backup.deleteTitle')}
          message={t('settings.backup.deleteConfirm', { name: backupLabel(deleteConfirm) })}
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          variant="danger"
          onConfirm={() => void handleDeleteBackup(deleteConfirm.backupDir)}
          onCancel={() => setDeleteConfirm(null)}
        />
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
