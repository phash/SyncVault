// ---------------------------------------------------------------------------
// SyncVault — EmailService against a real silent SMTP peer (no nodemailer mock)
// ---------------------------------------------------------------------------
// Review 2026-11-12 #72: a server that accepts the connection and never
// greets kept "Test-E-Mail senden" busy for 30 s (nodemailer's default
// greeting timeout), a filtered port for 2 min.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { EmailError } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import { EmailService } from './email-service.js';

describe('EmailService timeouts (real socket)', () => {
  let app: FastifyInstance;
  let server: net.Server;
  const sockets = new Set<net.Socket>();

  beforeEach(async () => {
    app = await createTestServer();
    server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.close();
  });

  it('gives up on a server that never greets within about ten seconds', async () => {
    const { port } = server.address() as AddressInfo;
    const email = new EmailService(app.repos.settings);
    email.updateConfig({
      smtp_host: '127.0.0.1',
      smtp_port: port,
      smtp_user: 'me@example.com',
      smtp_pass: 'pw',
      smtp_from: 'me@example.com',
      notification_email: 'admin@example.com',
      smtp_secure: false,
    });

    const started = Date.now();
    await expect(email.sendTestEmail()).rejects.toBeInstanceOf(EmailError);
    expect(Date.now() - started).toBeLessThan(12_000);
  }, 20_000);
});
