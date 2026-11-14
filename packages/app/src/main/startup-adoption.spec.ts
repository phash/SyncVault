// ---------------------------------------------------------------------------
// SyncVault — what a start does with whatever holds port 7432
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { startFailureKeyFor, startupResultFor } from './startup-adoption.js';

describe('startupResultFor', () => {
  it.each([true, false])('paired is ready (service registered: %s)', (registered) => {
    expect(startupResultFor('paired', registered)).toBe('ready');
  });

  it.each([true, false])('foreign is a failed start (service registered: %s)', (registered) => {
    expect(startupResultFor('foreign', registered)).toBe('port-in-use');
  });

  // M14 / H-2: with the service registered the app waits for it.
  it('waits for a registered service that is down or not paired yet', () => {
    expect(startupResultFor('unreachable', true)).toBe('wait-for-service');
    expect(startupResultFor('needs-pairing', true)).toBe('wait-for-service');
  });

  // Review 2026-11-12 #16: no service is registered, our own listen failed
  // with EADDRINUSE and nothing answers /health — a foreign program holds the
  // port. That was reported as a successful start: no engine, no scheduled
  // backup, no error, and a retry loop for a service that does not exist.
  it('fails when no service is registered and the port holder does not answer', () => {
    expect(startupResultFor('unreachable', false)).toBe('port-in-use');
  });

  it('still waits for a service started by hand (answers as a service)', () => {
    expect(startupResultFor('needs-pairing', false)).toBe('wait-for-service');
  });
});

describe('startFailureKeyFor', () => {
  // Review 2026-11-12 #61: "close the other program" is no help when the
  // other program is another Windows user's SyncVault.
  it('names the other session when another app instance holds the port', () => {
    expect(startFailureKeyFor({ state: 'foreign', reason: 'app-instance' })).toBe(
      'serviceError.otherSession',
    );
  });

  it('keeps the plain port text for a listener that failed the challenge', () => {
    expect(startFailureKeyFor({ state: 'foreign', reason: 'identity-mismatch' })).toBe(
      'serviceError.portInUse',
    );
  });

  it('keeps the plain port text for a listener that does not answer', () => {
    expect(startFailureKeyFor({ state: 'unreachable' })).toBe('serviceError.portInUse');
  });
});
