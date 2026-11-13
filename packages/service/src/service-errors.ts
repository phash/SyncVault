// ---------------------------------------------------------------------------
// SyncVault — Service-level domain errors
// ---------------------------------------------------------------------------
// Subclasses of the core `SyncVaultError` for genuine domain failures raised
// inside the service package. The project rule is "Custom error classes
// extending SyncVaultError" so a failure can be discriminated by `instanceof`
// at the boundary instead of catching a bare `Error` (CLEAN-06).
//
// These do NOT carry HTTP status codes — they are plain domain errors. Route
// handlers decide how to map them to a response (the global setErrorHandler in
// server.ts shapes the final envelope and strips messages for 5xx).
// ---------------------------------------------------------------------------

import { SyncVaultError } from '@syncvault/core';

/**
 * Thrown when an upstream AI provider (OpenAI-compatible / Anthropic / Ollama)
 * returns a non-OK HTTP response or an otherwise unusable reply.
 *
 * `status` carries the upstream HTTP status when one is available so callers
 * can branch on it (e.g. 401 → "check API key") without re-parsing the message.
 */
export class AiProviderError extends SyncVaultError {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message, 'AI_PROVIDER_ERROR', status !== undefined ? { status } : undefined);
    this.name = 'AiProviderError';
    this.status = status;
  }
}

/**
 * Review 2026-11-12 #177: Ollama runs, but the model the chat asks for is not
 * installed (its /api/chat answers 404). The routes answer 409 with this code,
 * so the chat can say what to do instead of "Fehler bei der KI-Antwort".
 */
export class OllamaModelMissingError extends SyncVaultError {
  constructor(model: string) {
    super(`Ollama model not installed: ${model}`, 'ai-model-missing', { model });
    this.name = 'OllamaModelMissingError';
  }
}

/**
 * Thrown when a license key payload fails structural validation before any
 * checksum derivation (e.g. wrong length / charset).
 */
export class InvalidLicenseError extends SyncVaultError {
  constructor(message: string) {
    super(message, 'INVALID_LICENSE');
    this.name = 'InvalidLicenseError';
  }
}

/**
 * The OS keyring module (keytar) could not be loaded — e.g. a Linux system
 * without libsecret. Only the optional AI key storage needs it; everything
 * else keeps working. The message is safe for clients: the loader's own
 * message names absolute paths and goes to the log only.
 */
export class KeyringUnavailableError extends SyncVaultError {
  constructor() {
    super(
      'The system keyring is not available, so the API key cannot be stored',
      'keyring-unavailable',
    );
    this.name = 'KeyringUnavailableError';
  }
}
