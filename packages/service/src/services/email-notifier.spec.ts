// ---------------------------------------------------------------------------
// SyncVault — job / workflow notification emails (SVC-5)
// ---------------------------------------------------------------------------
// Real engine, real tmp dirs, mocked SMTP: the assertion is that a finished
// or failed run actually produces a mail, and that the enable flag and a
// cancellation suppress it.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';
import { EmailService } from './email-service.js';
import { attachEmailNotifications } from './email-notifier.js';
import { RunStatus } from '@syncvault/core';

const mockSendMail = vi.fn().mockResolvedValue({ messageId: 'id' });

// `getFileLogger()` hands back a fresh silent logger when `initFileLogger`
// was never called, so the module is intercepted to observe warnings.
const fileLoggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    getFileLogger: () => fileLoggerMock as unknown as ReturnType<typeof actual.getFileLogger>,
  };
});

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

  it('mails a completed job when notifications are enabled in mode "all"', async () => {
    new EmailService(app.repos.settings).setEnabled(true);
    new EmailService(app.repos.settings).setMode('all');
    writeFileSync(join(src, 'a.txt'), 'a');
    const job = app.repos.jobs.create(jobPayload(src, dst));

    await runToEnd(job.id);

    expect(mockSendMail).toHaveBeenCalledOnce();
    expect(mockSendMail.mock.calls[0]?.[0]).toMatchObject({
      to: 'admin@example.com',
      subject: `[SyncVault] ${hostname()}: Job „Nightly Documents“ abgeschlossen`,
    });
  });

  it('mails a failed job', async () => {
    new EmailService(app.repos.settings).setEnabled(true);
    const job = app.repos.jobs.create(jobPayload(join(src, 'missing'), dst));

    await runToEnd(job.id);

    expect(mockSendMail).toHaveBeenCalledOnce();
    expect(mockSendMail.mock.calls[0]?.[0]).toMatchObject({
      subject: `[SyncVault] ${hostname()}: Job „Nightly Documents“ fehlgeschlagen`,
    });
  });

  // Review 2026-11-12 #39: the mail used the English diagnostic although the
  // run row carries a code the app tells in the user's language.
  it('mails a failed job with the reason its run row names', async () => {
    new EmailService(app.repos.settings).setEnabled(true);
    const job = app.repos.jobs.create(jobPayload(src, dst));
    const run = app.repos.runs.create({ jobId: job.id });
    app.repos.runs.markAsFinished(
      run.id,
      RunStatus.Error,
      'Destination is not reachable: M:\\ (root-unreachable)',
      'RUN_DESTINATION_UNREACHABLE',
    );

    app.syncEngine.emit('job:error', { jobId: job.id, runId: run.id, error: 'x' });
    await notifier.pending();

    const mail = mockSendMail.mock.calls[0]?.[0] as { html: string };
    expect(mail.html).toContain('Das Ziel ist nicht erreichbar.');
  });

  it('mails a failed workflow without a message with a localized error count', async () => {
    new EmailService(app.repos.settings).setEnabled(true);
    const workflow = app.repos.workflows.create({
      name: 'Ohne Grund',
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
      ],
      edges: [],
      triggers: [],
      enabled: true,
    });
    const run = app.repos.runs.create({ workflowId: workflow.id });
    app.repos.runs.markAsFinished(run.id, RunStatus.Error);
    app.syncEngine.emit('workflow:finished', {
      workflowId: workflow.id,
      runId: run.id,
      cancelled: false,
      status: RunStatus.Error,
      summary: {
        runId: run.id,
        workflowId: workflow.id,
        success: false,
        partial: false,
        durationMs: 1000,
        filesScanned: 0,
        filesCopied: 0,
        bytesTransferred: 0,
        throughputBytes: 0,
        errors: 3,
        skipped: 0,
        stepResults: [],
      },
    });
    await notifier.pending();

    const mail = mockSendMail.mock.calls[0]?.[0] as { html: string };
    expect(mail.html).toContain('3 Fehler');
    expect(mail.html).not.toContain('error(s)');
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
    new EmailService(app.repos.settings).setMode('all');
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
    const done = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
    expect(done.subject).toBe(
      `[SyncVault] ${hostname()}: Workflow „Sicherung Fotos“ abgeschlossen`,
    );
    // Review 2026-11-12 #63: names the computer; a Sicherung counts no
    // deletions, so there is no "Gelöscht: 0" row.
    expect(done.html).toContain(`<td>${hostname()}</td>`);
    expect(done.html).not.toContain('Gelöscht');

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

  // 0.10.4: a failed Sicherung has a run row now, so the mail can say WHY —
  // and it is still exactly ONE mail: workflows send no job:* events.
  it('mails a failed workflow once, with its first error', async () => {
    new EmailService(app.repos.settings).setEnabled(true);
    const workflow = app.repos.workflows.create({
      name: 'Sicherung Fotos',
      description: '',
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: join(src, 'unplugged') },
          retryCount: 0,
          retryDelayMs: 0,
        },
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
    const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
    expect(mail.subject).toBe(
      `[SyncVault] ${hostname()}: Workflow „Sicherung Fotos“ fehlgeschlagen`,
    );
    expect(mail.html).toContain('Source folder is not available');
    expect(mail.html).toContain('Verlauf von SyncVault');
    expect(mail.html).not.toContain('see the run log');
    expect(mail.html).toContain(`<td>${hostname()}</td>`);
  });

  // Review 2026-11-12 #96: a Sicherung whose start itself failed (a database
  // read right after the run row was written) ended without any event — an
  // unattended run failed and nobody was mailed.
  it('mails a workflow that could not even start', async () => {
    new EmailService(app.repos.settings).setEnabled(true);
    const workflow = app.repos.workflows.create({
      name: 'Sicherung Praxis',
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
      ],
      edges: [],
      triggers: [],
      enabled: true,
    });
    vi.spyOn(app.repos.settings, 'get').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });

    await expect(app.syncEngine.runWorkflow(workflow.id)).rejects.toThrow('database is locked');
    await notifier.pending();

    expect(mockSendMail).toHaveBeenCalledOnce();
    const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
    expect(mail.subject).toBe(
      `[SyncVault] ${hostname()}: Workflow „Sicherung Praxis“ fehlgeschlagen`,
    );
    expect(mail.html).toContain('database is locked');
  });

  // A file-watcher job finishes every few minutes. Mailing every success
  // floods the inbox until the user turns notifications off altogether — and
  // then misses the one failure mail that mattered. Default: problems only.
  describe('notification mode', () => {
    it('defaults to failures: a successful job sends nothing', async () => {
      const email = new EmailService(app.repos.settings);
      email.setEnabled(true);
      expect(email.getMode()).toBe('failures');
      writeFileSync(join(src, 'a.txt'), 'a');
      const job = app.repos.jobs.create(jobPayload(src, dst));

      await runToEnd(job.id);

      expect(app.repos.runs.findByJobId(job.id)[0]?.status).toBe('success');
      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it('mails a Warning run in failures mode — an incomplete run is a problem', async () => {
      new EmailService(app.repos.settings).setEnabled(true);
      writeFileSync(join(src, 'both.txt'), 'source edit');
      writeFileSync(join(dst, 'both.txt'), 'dest edit, longer');
      const job = app.repos.jobs.create({
        ...jobPayload(src, dst),
        type: 'sync-two' as never,
        options: { conflictStrategy: 'manual' as never, deleteOrphans: false },
      });

      await runToEnd(job.id);

      const run = app.repos.runs.findByJobId(job.id)[0];
      expect(run?.status).toBe('warning');
      expect(mockSendMail).toHaveBeenCalledOnce();
      // Review 2026-11-12 #15: the mail says it is a warning, and why.
      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe(
        `[SyncVault] ${hostname()}: Job „Nightly Documents“ mit Warnungen beendet`,
      );
      expect(mail.html).not.toContain('erfolgreich');
      expect(mail.html).toContain('class="status-warning"');
      expect(run?.errorMessage).toContain('conflict');
      expect(mail.html).toContain(run?.errorMessage ?? '<missing reason>');
    });

    it('mails a Warning workflow with the reason from its run row', async () => {
      new EmailService(app.repos.settings).setEnabled(true);
      const workflow = app.repos.workflows.create({
        name: 'Sicherung Praxis',
        description: '',
        steps: [
          { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
        ],
        edges: [],
        triggers: [],
        enabled: true,
      });
      const run = app.repos.runs.create({ workflowId: workflow.id });
      app.repos.runs.markAsFinished(run.id, RunStatus.Warning, '2 file(s) could not be read');

      app.syncEngine.emit('workflow:finished', {
        workflowId: workflow.id,
        runId: run.id,
        cancelled: false,
        status: RunStatus.Warning,
        summary: {
          runId: run.id,
          workflowId: workflow.id,
          success: true,
          partial: true,
          durationMs: 1000,
          filesScanned: 5,
          filesCopied: 3,
          bytesTransferred: 0,
          throughputBytes: 0,
          errors: 2,
          skipped: 0,
          stepResults: [],
        },
      });
      await notifier.pending();

      expect(mockSendMail).toHaveBeenCalledOnce();
      const mail = mockSendMail.mock.calls[0]?.[0] as { subject: string; html: string };
      expect(mail.subject).toBe(
        `[SyncVault] ${hostname()}: Workflow „Sicherung Praxis“ mit Warnungen beendet`,
      );
      expect(mail.html).not.toContain('erfolgreich');
      expect(mail.html).not.toContain('Gelöscht');
      expect(mail.html).toContain('2 file(s) could not be read');
    });

    // Review 2026-11-12 #130: only a workflow that writes a backup is a
    // Sicherung; a source → move workflow is a "Workflow", as the app says.
    it('calls a workflow with a backup step a Sicherung, any other a Workflow', async () => {
      new EmailService(app.repos.settings).setEnabled(true);
      const step = (id: string, type: string, config: Record<string, unknown>) => ({
        id,
        type,
        config,
        retryCount: 0,
        retryDelayMs: 0,
      });
      const backup = app.repos.workflows.create({
        name: 'Nachts',
        description: '',
        steps: [
          step('source-1', 'source', { path: src }),
          step('backup-1', 'backup', {
            destDir: dst,
            nameTemplate: 'sich_%YYYY%MM%DD',
            packed: true,
            format: 'zip',
          }),
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
        triggers: [],
        enabled: true,
      } as never);
      const move = app.repos.workflows.create({
        name: 'Scans verschieben',
        description: '',
        steps: [
          step('source-1', 'source', { path: src }),
          step('move-1', 'move', { destPath: dst }),
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'move-1', condition: 'always' }],
        triggers: [],
        enabled: true,
      } as never);
      for (const wf of [backup, move]) {
        const run = app.repos.runs.create({ workflowId: wf.id });
        app.repos.runs.markAsFinished(run.id, RunStatus.Error, 'boom');
        app.syncEngine.emit('workflow:finished', {
          workflowId: wf.id,
          runId: run.id,
          cancelled: false,
          status: RunStatus.Error,
          summary: {
            runId: run.id,
            workflowId: wf.id,
            success: false,
            partial: false,
            durationMs: 1000,
            filesScanned: 0,
            filesCopied: 0,
            bytesTransferred: 0,
            throughputBytes: 0,
            errors: 1,
            skipped: 0,
            stepResults: [],
          },
        });
      }
      await notifier.pending();

      const subjects = mockSendMail.mock.calls.map((c) => (c[0] as { subject: string }).subject);
      expect(subjects).toEqual([
        `[SyncVault] ${hostname()}: Sicherung „Nachts“ fehlgeschlagen`,
        `[SyncVault] ${hostname()}: Workflow „Scans verschieben“ fehlgeschlagen`,
      ]);
    });

    it('mails a successful workflow only in mode "all"', async () => {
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
      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it('warns ONCE when notifications are on but SMTP is not configured', async () => {
      new EmailService(app.repos.settings).setEnabled(true);
      app.repos.settings.delete('smtp_host');
      fileLoggerMock.warn.mockClear();
      const job = app.repos.jobs.create(jobPayload(join(src, 'missing'), dst));

      await runToEnd(job.id);
      await runToEnd(job.id);

      expect(mockSendMail).not.toHaveBeenCalled();
      const smtpWarnings = fileLoggerMock.warn.mock.calls.filter(([msg]) =>
        /SMTP/i.test(String(msg)),
      );
      expect(smtpWarnings).toHaveLength(1);
    });
  });
});
