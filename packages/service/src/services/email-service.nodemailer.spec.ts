// ---------------------------------------------------------------------------
// EmailService — nodemailer is loaded on the first send (review 2026-11-12
// #16; review of fix run 4)
// ---------------------------------------------------------------------------
// A rejected import was cached for the life of the process: every later
// mail got the same rejection and failure notifications stopped silently.
// The error also escaped the SmtpSendError wrapping (a code-less 500).
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';
import { EmailService, SmtpSendError, nodemailerLoader } from './email-service.js';

const mockSendMail = vi.fn().mockResolvedValue({ messageId: 'test-id' });

describe('EmailService — loading nodemailer', () => {
  let app: FastifyInstance;
  let emailService: EmailService;
  const realLoad = nodemailerLoader.load;

  beforeEach(async () => {
    app = await createTestServer();
    emailService = new EmailService(app.repos.settings);
    emailService.updateConfig({
      smtp_host: 'smtp.example.com',
      smtp_port: 587,
      smtp_user: 'user@example.com',
      smtp_pass: 'secret123',
      smtp_from: 'syncvault@example.com',
      notification_email: 'admin@example.com',
      smtp_secure: false,
    });
  });
  afterEach(async () => {
    nodemailerLoader.load = realLoad;
    await app.close();
  });

  it('a failed import is a SmtpSendError, and the next mail imports again', async () => {
    let calls = 0;
    nodemailerLoader.load = async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
      return {
        default: { createTransport: () => ({ sendMail: mockSendMail, close: () => undefined }) },
      } as unknown as Awaited<ReturnType<typeof realLoad>>;
    };

    await expect(emailService.sendTestEmail()).rejects.toBeInstanceOf(SmtpSendError);
    await expect(emailService.sendTestEmail()).resolves.toBeUndefined();
    expect(calls).toBe(2);
    expect(mockSendMail).toHaveBeenCalledOnce();
  });
});
