// ---------------------------------------------------------------------------
// SyncVault — fatal "service failed" screen text (APP-29)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { SERVICE_FAILURE_TEXT, serviceFailureText } from './service-failure-text.js';

describe('serviceFailureText', () => {
  it('uses the first supported candidate (i18n language, then navigator.language)', () => {
    expect(serviceFailureText(['fr', 'de-DE']).title).toBe(SERVICE_FAILURE_TEXT.fr.title);
    expect(serviceFailureText([undefined, 'it-IT']).title).toBe(SERVICE_FAILURE_TEXT.it.title);
    expect(serviceFailureText(['xx', 'es-MX']).unknownError).toBe('Error desconocido');
  });

  it('falls back to German', () => {
    expect(serviceFailureText(['ja-JP']).title).toBe(
      'SyncVault konnte den Hintergrunddienst nicht starten',
    );
    expect(serviceFailureText([]).unknownError).toBe('Unbekannter Fehler');
  });

  it('has real (distinct, non-empty) text in all five languages', () => {
    const titles = Object.values(SERVICE_FAILURE_TEXT).map((t) => t.title);
    expect(new Set(titles).size).toBe(5);
    for (const t of Object.values(SERVICE_FAILURE_TEXT)) {
      expect(t.title.length).toBeGreaterThan(0);
      expect(t.unknownError.length).toBeGreaterThan(0);
      expect(t.hint.length).toBeGreaterThan(0);
    }
  });

  // Review 2026-11-12 #26: the screen replaces the titlebar of the frameless
  // window, so it carries its own two buttons.
  it('has a label for both buttons in all five languages', () => {
    for (const t of Object.values(SERVICE_FAILURE_TEXT)) {
      expect(t.restart.length).toBeGreaterThan(0);
      expect(t.close.length).toBeGreaterThan(0);
    }
    expect(new Set(Object.values(SERVICE_FAILURE_TEXT).map((t) => t.restart)).size).toBe(5);
    expect(new Set(Object.values(SERVICE_FAILURE_TEXT).map((t) => t.close)).size).toBe(5);
  });
});
