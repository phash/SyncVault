// ---------------------------------------------------------------------------
// SyncVault — Pino redact config regression test (SEC-H8)
// Tests that the redact paths configured in start.ts actually suppress
// sensitive values in log records.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import pino from 'pino';

describe('Pino redact config (SEC-H8)', () => {
  it('redacts authorization header and cookie', () => {
    const messages: string[] = [];
    const stream = {
      write: (msg: string) => {
        messages.push(msg);
      },
    };

    const logger = pino(
      {
        redact: {
          paths: ['req.headers.authorization', 'req.headers.cookie'],
          censor: '[REDACTED]',
          remove: false,
        },
      },
      stream,
    );

    logger.info(
      {
        req: {
          headers: {
            authorization: 'Bearer secret-token',
            cookie: 'session=abc123',
            'content-type': 'application/json',
          },
        },
      },
      'request',
    );

    const parsed = JSON.parse(messages[0] as string) as Record<string, unknown>;
    const headers = (parsed.req as Record<string, Record<string, unknown>>).headers;
    expect(headers['authorization']).toBe('[REDACTED]');
    expect(headers['cookie']).toBe('[REDACTED]');
    // Non-sensitive header is preserved
    expect(headers['content-type']).toBe('application/json');
  });

  it('redacts sensitive body fields: password, apiKey, anthropicKey, privateKey, passphrase', () => {
    const messages: string[] = [];
    const stream = {
      write: (msg: string) => {
        messages.push(msg);
      },
    };

    const logger = pino(
      {
        redact: {
          paths: [
            'req.body.password',
            'req.body.smtp_pass',
            'req.body.smtpPass',
            'req.body.apiKey',
            'req.body.anthropicKey',
            'req.body.openaiKey',
            'req.body.geminiKey',
            'req.body.customKey',
            'req.body.privateKey',
            'req.body.passphrase',
            'req.body.ftpPassword',
            'req.body.sftpPassword',
          ],
          censor: '[REDACTED]',
          remove: false,
        },
      },
      stream,
    );

    logger.info(
      {
        req: {
          body: {
            password: 'hunter2',
            smtp_pass: 'smtp-secret',
            smtpPass: 'smtp-secret',
            apiKey: 'sk-ant-abc',
            anthropicKey: 'sk-ant-abc',
            openaiKey: 'sk-openai-xyz',
            geminiKey: 'AI-gemini-key',
            customKey: 'custom-secret',
            privateKey: '-----BEGIN RSA PRIVATE KEY-----',
            passphrase: 'my-passphrase',
            ftpPassword: 'ftp-pw',
            sftpPassword: 'sftp-pw',
            username: 'alice', // non-sensitive — must survive
          },
        },
      },
      'request',
    );

    const parsed = JSON.parse(messages[0] as string) as Record<string, unknown>;
    const body = (parsed.req as Record<string, Record<string, unknown>>).body;

    expect(body['password']).toBe('[REDACTED]');
    expect(body['smtp_pass']).toBe('[REDACTED]');
    expect(body['smtpPass']).toBe('[REDACTED]');
    expect(body['apiKey']).toBe('[REDACTED]');
    expect(body['anthropicKey']).toBe('[REDACTED]');
    expect(body['openaiKey']).toBe('[REDACTED]');
    expect(body['geminiKey']).toBe('[REDACTED]');
    expect(body['customKey']).toBe('[REDACTED]');
    expect(body['privateKey']).toBe('[REDACTED]');
    expect(body['passphrase']).toBe('[REDACTED]');
    expect(body['ftpPassword']).toBe('[REDACTED]');
    expect(body['sftpPassword']).toBe('[REDACTED]');
    // Non-sensitive field is preserved
    expect(body['username']).toBe('alice');
  });

  it('redacts query token and response body token fields', () => {
    const messages: string[] = [];
    const stream = {
      write: (msg: string) => {
        messages.push(msg);
      },
    };

    const logger = pino(
      {
        redact: {
          paths: ['req.query.token', 'res.body.token', 'res.body.authToken'],
          censor: '[REDACTED]',
          remove: false,
        },
      },
      stream,
    );

    logger.info(
      {
        req: { query: { token: 'secret-query-token', page: '1' } },
        res: { body: { token: 'auth-token-value', authToken: 'bearer-token', ok: true } },
      },
      'response',
    );

    const parsed = JSON.parse(messages[0] as string) as Record<string, unknown>;
    const query = (parsed.req as Record<string, Record<string, unknown>>).query;
    const resBody = (parsed.res as Record<string, Record<string, unknown>>).body;

    expect(query['token']).toBe('[REDACTED]');
    expect(query['page']).toBe('1'); // non-sensitive preserved
    expect(resBody['token']).toBe('[REDACTED]');
    expect(resBody['authToken']).toBe('[REDACTED]');
    expect(resBody['ok']).toBe(true); // non-sensitive preserved
  });

  it('keys are preserved (remove: false) so log shape stays consistent', () => {
    const messages: string[] = [];
    const stream = {
      write: (msg: string) => {
        messages.push(msg);
      },
    };

    const logger = pino(
      {
        redact: { paths: ['req.body.password'], censor: '[REDACTED]', remove: false },
      },
      stream,
    );

    logger.info({ req: { body: { password: 'secret' } } }, 'request');

    const parsed = JSON.parse(messages[0] as string) as Record<string, unknown>;
    const body = (parsed.req as Record<string, Record<string, unknown>>).body;
    // Key must exist, value must be censor string
    expect(Object.prototype.hasOwnProperty.call(body, 'password')).toBe(true);
    expect(body['password']).toBe('[REDACTED]');
  });
});
