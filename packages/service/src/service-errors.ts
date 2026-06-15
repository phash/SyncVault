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
 * Thrown when a license key payload fails structural validation before any
 * checksum derivation (e.g. wrong length / charset).
 */
export class InvalidLicenseError extends SyncVaultError {
  constructor(message: string) {
    super(message, 'INVALID_LICENSE');
    this.name = 'InvalidLicenseError';
  }
}
