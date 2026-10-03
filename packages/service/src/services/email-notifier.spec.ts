// ---------------------------------------------------------------------------
// SyncVault — job / workflow notification emails (SVC-5)
// ---------------------------------------------------------------------------
// Real engine, real tmp dirs, mocked SMTP: the assertion is that a finished
// or failed run actually produces a mail, and that the enable flag and a
// cancellation suppress it.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';
import { EmailService } from './email-service.js';
import { attachEmailNotifications } from './email-notifier.js';

const mockSendMail = vi.fn().mockResolvedValue({ messageId: 'id' });

vi.mock('nodemailer', () => ({
  default: {
    createTransport: vi.fn(() => ({ sendMail: mockSendMail, close: vi.fn() })),
  },
}));

function jobPayload(
  src: string,
  dst: string,
): Parameters<FastifyInstance['repos']['jobs']['create']>[0] {
  return {
    name: 'Nightly Documents',
    description: '',
    type: 'backup' as never,
    source: { type: 'local', path: src },
    destination: { type: 'local', path: dst },
    triggers: [],
    filters: {},
    options: {
      conflictStrategy: 'newer-wins' as never,
      retryCount: 0,
      retryDelayMs: 0,
      versionBackup: false,
      deleteOrphans: false,
    },
    enabled: true,
  };
}

describe('attachEmailNotifications (SVC-5)', () => {
  let app: FastifyInstance;
  let src: string;
  let dst: string;
  let notifier: ReturnType<typeof attachEmailNotifications>;

  beforeEach(async () => {
    app = await createTestServer();
    src = mkdtempSync(join(tmpdir(), 'sv-notify-src-'));
    dst = mkdtempSync(join(tmpdir(), 'sv-notify-dst-'));
    mockSendMail.mockClear();
    const email = new EmailService(app.repos.settings);
    email.updateConfig({
      smtp_host: 'smtp.example.com',
      smtp_port: 587,
      smtp_user: 'me@example.com',
      smtp_pass: 'pw',
      notification_email: 'admin@example.com',
    });
    // A notifier of our own so the test can await its sends; the server's
    // built-in one is detached so a mail is not counted twice.
    app.syncEngine.removeAllListeners('job:finished');
    app.syncEngine.removeAllListeners('job:error');
    app.syncEngine.removeAllListeners('workflow:finished');
    notifier = attachEmailNotifications(app.syncEngine, app.repos, email);
  });

  afterEach(async () => {
    await app.close();
    rmSync(src, { recursive: true, force: true });
    rmSync(dst, { recursive: true, force: true });
  });

  async function runToEnd(jobId: string): Promise<void> {
    const done = new Promise<void>((resolve) => {
      app.syncEngine.once('job:finished', () => resolve());
      app.syncEngine.once('job:error', () => resolve());
    });
    app.syncEngine.runJob(jobId);
    await done;
    await notifier.pending();
  }

  it('mails a completed job when notifications are enabled', async () => {
    new EmailService(app.repos.settings).setEnabled(true);
    writeFileSync(join(src, 'a.txt'), 'a');
    const job = app.repos.jobs.create(jobPayload(src, dst));

    await runToEnd(job.id);

    expect(mockSendMail).toHaveBeenCalledOnce();
    expect(mockSendMail.mock.calls[0]?.[0]).toMatchObject({
      to: 'admin@example.com',
      subject: '[SyncVault] Job Completed: Nightly Documents',
    });
  });

  it('mails a failed job', async () => {
    new EmailService(app.repos.settings).setEnabled(true);
    const job = app.repos.jobs.create(jobPayload(join(src, 'missing'), dst));

    await runToEnd(job.id);

    expect(mockSendMail).toHaveBeenCalledOnce();
    expect(mockSendMail.mock.calls[0]?.[0]).toMatchObject({
      subject: '[SyncVault] Job Failed: Nightly Documents',
    });
  });

  it('sends nothing while notifications are disabled', async () => {
    writeFileSync(join(src, 'a.txt'), 'a');
    const job = app.repos.jobs.create(jobPayload(src, dst));

    await runToEnd(job.id);

    expect(mockSendMail).not.toHaveBeenCalled();
  });

  it('a broken SMTP server never disturbs the run', async () => {
    new EmailService(app.repos.settings).setEnabled(true);
    mockSendMail.mockRejectedValueOnce(new Error('relay refused'));
    writeFileSync(join(src, 'a.txt'), 'a');
    const job = app.repos.jobs.create(jobPayload(src, dst));

    await runToEnd(job.id);

    expect(app.repos.runs.findByJobId(job.id)[0]?.status).toBe('success');
  });

  it('mails a finished workflow, and not a cancelled one', async () => {
    new EmailService(app.repos.settings).setEnabled(true);
    const workflow = app.repos.workflows.create({
      name: 'Sicherung Fotos',
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
      ],
      edges: [],
      triggers: [],
      enabled: true,
    });

    const finished = new Promise<void>((resolve) => {
      app.syncEngine.once('workflow:finished', () => resolve());
    });
    await app.syncEngine.runWorkflow(workflow.id);
    await finished;
    await notifier.pending();
    expect(mockSendMail).toHaveBeenCalledOnce();
    expect(mockSendMail.mock.calls[0]?.[0]).toMatchObject({
      subject: '[SyncVault] Job Completed: Sicherung Fotos',
    });

    mockSendMail.mockClear();
    const cancelled = new Promise<void>((resolve) => {
      app.syncEngine.once('workflow:finished', () => resolve());
    });
    await app.syncEngine.runWorkflow(workflow.id);
    app.syncEngine.cancelJob(workflow.id);
    await cancelled;
    await notifier.pending();
    expect(mockSendMail).not.toHaveBeenCalled();
  });
});
