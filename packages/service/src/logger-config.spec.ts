// ---------------------------------------------------------------------------
// SyncVault — logger-config unit tests (CODE-C1)
// ---------------------------------------------------------------------------
// Verifies that `withRedactDefaults()` correctly merges the shared redact
// paths + req serializer into every valid Fastify logger option shape.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import type { FastifyRequest } from 'fastify';
import {
  LOGGER_REDACT_PATHS,
  LOGGER_REDACT_CONFIG,
  loggerReqSerializer,
  withRedactDefaults,
} from './logger-config.js';

describe('logger-config', () => {
  describe('LOGGER_REDACT_PATHS', () => {
    it('includes the authorization header', () => {
      expect(LOGGER_REDACT_PATHS).toContain('req.headers.authorization');
    });

    it('includes all known credential body fields', () => {
      // Defence against accidental deletions in a future cleanup
      const required = [
        'req.body.password',
        'req.body.apiKey',
        'req.body.anthropicKey',
        'req.body.openaiKey',
        'req.body.geminiKey',
        'req.body.customKey',
        'req.body.privateKey',
        'req.body.passphrase',
        'req.body.ftpPassword',
        'req.body.sftpPassword',
      ];
      for (const path of required) {
        expect(LOGGER_REDACT_PATHS).toContain(path);
      }
    });

    it('includes the query-string token path', () => {
      expect(LOGGER_REDACT_PATHS).toContain('req.query.token');
    });

    it('includes the response-body token paths', () => {
      expect(LOGGER_REDACT_PATHS).toContain('res.body.token');
      expect(LOGGER_REDACT_PATHS).toContain('res.body.authToken');
    });
  });

  describe('LOGGER_REDACT_CONFIG', () => {
    it('exposes the shared paths array', () => {
      expect(LOGGER_REDACT_CONFIG.paths).toEqual(LOGGER_REDACT_PATHS);
    });

    it('censors values without removing keys', () => {
      expect(LOGGER_REDACT_CONFIG.censor).toBe('[REDACTED]');
      expect(LOGGER_REDACT_CONFIG.remove).toBe(false);
    });
  });

  describe('loggerReqSerializer', () => {
    // Minimal FastifyRequest shape — enough for the serializer's reads
    function stubRequest(url: string): FastifyRequest {
      return {
        method: 'POST',
        url,
        hostname: 'localhost:7432',
        ip: '127.0.0.1',
        socket: { remotePort: 54321 },
      } as unknown as FastifyRequest;
    }

    it('scrubs ?token=... from the URL', () => {
      const out = loggerReqSerializer(stubRequest('/api/jobs?token=secret123'));
      expect(out['url']).toBe('/api/jobs?token=[REDACTED]');
    });

    it('scrubs &token=... from the URL', () => {
      const out = loggerReqSerializer(stubRequest('/api/jobs?page=1&token=secret123'));
      expect(out['url']).toBe('/api/jobs?page=1&token=[REDACTED]');
    });

    it('leaves URLs without a token untouched', () => {
      const out = loggerReqSerializer(stubRequest('/api/jobs?page=1'));
      expect(out['url']).toBe('/api/jobs?page=1');
    });

    it('exposes the fields Pino needs for structured logging', () => {
      const out = loggerReqSerializer(stubRequest('/health'));
      expect(out).toMatchObject({
        method: 'POST',
        url: '/health',
        hostname: 'localhost:7432',
        remoteAddress: '127.0.0.1',
        remotePort: 54321,
      });
    });
  });

  describe('withRedactDefaults', () => {
    it('returns false unchanged when logger: false', () => {
      expect(withRedactDefaults(false)).toBe(false);
    });

    it('builds a full config with defaults when logger: undefined', () => {
      const result = withRedactDefaults(undefined) as Record<string, unknown>;
      expect(result['level']).toBe('info');
      expect((result['serializers'] as Record<string, unknown>)['req']).toBe(loggerReqSerializer);
      expect(result['redact']).toEqual(LOGGER_REDACT_CONFIG);
    });

    it('builds a full config with defaults when logger: true', () => {
      const result = withRedactDefaults(true) as Record<string, unknown>;
      expect(result['level']).toBe('info');
      expect((result['serializers'] as Record<string, unknown>)['req']).toBe(loggerReqSerializer);
      expect(result['redact']).toEqual(LOGGER_REDACT_CONFIG);
    });

    it('injects defaults into a plain object without redact', () => {
      const result = withRedactDefaults({ level: 'debug' }) as Record<string, unknown>;
      expect(result['level']).toBe('debug');
      expect((result['serializers'] as Record<string, unknown>)['req']).toBe(loggerReqSerializer);
      expect(result['redact']).toEqual(LOGGER_REDACT_CONFIG);
    });

    it('respects a caller-supplied redact config (explicit override)', () => {
      const customRedact = { paths: ['custom.field'], censor: '***', remove: true };
      const result = withRedactDefaults({
        level: 'warn',
        redact: customRedact,
      }) as Record<string, unknown>;
      expect(result['redact']).toBe(customRedact);
    });

    it('respects a caller-supplied req serializer', () => {
      const customReq = (_r: FastifyRequest) => ({ custom: true });
      const result = withRedactDefaults({
        serializers: { req: customReq },
      }) as Record<string, unknown>;
      expect((result['serializers'] as Record<string, unknown>)['req']).toBe(customReq);
    });

    it('does not mutate the caller-supplied options object', () => {
      const input = { level: 'info' };
      const result = withRedactDefaults(input) as Record<string, unknown>;
      expect(result).not.toBe(input);
      // Caller object stays clean — no leaked redact/serializers
      expect((input as Record<string, unknown>)['redact']).toBeUndefined();
      expect((input as Record<string, unknown>)['serializers']).toBeUndefined();
    });
  });
});
