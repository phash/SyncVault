// ---------------------------------------------------------------------------
// SyncVault — settings key classification
// ---------------------------------------------------------------------------
// One module answers two questions for every settings key: is its value a
// secret (redact it in every response, blank it in every backup copy), and
// may the generic `PUT /api/settings` write it. Both answers used to live as
// hand-written lists inside settings-routes.ts; the H2 audit finding showed
// what a second list does — it drifts, and the key it forgets is a back door.
// ---------------------------------------------------------------------------

import type { SettingsRepository } from '@syncvault/core';

/**
 * Keys whose VALUE is a credential. Redacted to `***` by `GET /settings`,
 * refused by the generic PUT, and removed from every config-backup copy.
 */
export const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  'auth_token',
  // Hashes of the paired service-mode clients (auth.ts). Not the tokens, but
  // nobody may add their own through the generic PUT, and backups drop them.
  'auth_clients',
  'smtp_pass',
  // The settings page stored the SMTP password under this camelCase key
  // through the generic PUT (SVC-5). The startup migration moves it to
  // `smtp_pass`; until it has run, the row must never be echoed back.
  'smtpPassword',
  'ai_anthropic_key',
  'ai_openai_key',
  'ai_mistral_key',
  'ai_gemini_key',
  'ai_custom_key',
  // The AI Bot licence. It is credential-shaped — it is what `/api/ai/status`
  // reports `licensed` from — and the generic PUT could write it around
  // `POST /api/ai/license`, the endpoint that validates the checksum.
  'ai_license_key',
]);

/**
 * Keys that are not secrets themselves but decide where a secret is SENT, or
 * that need validation only their own route applies.
 *
 * SEC-11 (review 2026-10-03): the generic PUT accepted `ai_custom_url` and
 * `ai_backend`. Point the custom URL at your own server, select it, send one
 * chat message — and the stored provider key arrives in your logs. The
 * dedicated `PATCH /api/ai/settings` validates the URL against SSRF rules and
 * refuses a URL change that does not re-enter the key.
 */
const DEDICATED_ROUTE_KEYS: ReadonlySet<string> = new Set([
  'file_path_allowed_roots', // PUT /api/settings/allowed-roots (path-policy-routes)
  'backup_staging_dir', // PUT /api/settings/backup-staging (backup-staging-routes, 0.10.4 §C.1)
  'ai_backend', // PATCH /api/ai/settings
  'ai_custom_url', // PATCH /api/ai/settings
]);

/**
 * Every email/SMTP key, in either spelling (`smtp_host`, `smtpHost`,
 * `notification_email`, `emailRecipient`, `enableEmail`, …). The same
 * exfiltration as above with `smtp_host`, and the camelCase spelling is what
 * made the settings page save a configuration the EmailService never read
 * (SVC-5). All of it goes through `PUT /api/settings/email`.
 */
const EMAIL_KEY_PATTERN = /^(smtp|email|notification_?email|enable_?email)/i;

/** May the generic `PUT /api/settings` write `key`? Derived, never listed twice. */
export function isForbiddenForGenericPut(key: string): boolean {
  return SENSITIVE_KEYS.has(key) || DEDICATED_ROUTE_KEYS.has(key) || EMAIL_KEY_PATTERN.test(key);
}

/** Copy of `settings` with every sensitive value replaced by `***`. */
export function redactSettings(settings: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(settings)) {
    redacted[key] = SENSITIVE_KEYS.has(key) ? '***' : value;
  }
  return redacted;
}

/**
 * Canonical key for each spelling the settings page used to write. The enable
 * flag never had a canonical key — the EmailService had no notion of it.
 */
const LEGACY_EMAIL_KEYS: ReadonlyArray<readonly [legacy: string, canonical: string]> = [
  ['smtpHost', 'smtp_host'],
  ['smtpPort', 'smtp_port'],
  ['smtpUser', 'smtp_user'],
  ['smtpPassword', 'smtp_pass'],
  ['emailRecipient', 'notification_email'],
  ['enableEmail', 'notification_email_enabled'],
];

/**
 * One-shot move of the camelCase email settings to the keys the EmailService
 * reads, then delete the camelCase rows — the password among them sat in the
 * settings table in plaintext under a name no redaction list knew.
 *
 * Idempotent and cheap (six point reads), so it simply runs on every start.
 * A canonical value that is already set wins: it was written through the
 * dedicated route, which validates, and the legacy one never took effect.
 */
export function migrateLegacyEmailSettings(settings: SettingsRepository): void {
  for (const [legacy, canonical] of LEGACY_EMAIL_KEYS) {
    const value = settings.get(legacy);
    if (value === null) continue;
    if (value !== '' && settings.get(canonical) === null) {
      settings.set(canonical, value);
    }
    settings.delete(legacy);
  }
}
