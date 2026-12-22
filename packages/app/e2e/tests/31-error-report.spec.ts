// ---------------------------------------------------------------------------
// SyncVault E2E — "Fehler an den Entwickler schicken" (0.11.2)
// ---------------------------------------------------------------------------
// The real app with its embedded service: Hilfe → button → description,
// consent, Senden. A local stub on 127.0.0.1 stands in for the MRD report
// intake (mrd-report-1, since 0.12.1; SYNCVAULT_REPORT_URL, honoured only
// unpackaged and only for plain http on 127.0.0.1; SYNCVAULT_REPORT_KEY
// likewise). The test holds the multipart form the stub got against what the
// user typed — and checks that the app's own service token, which the
// report's service items are fetched with, is not in it.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  makeRealSyncDirs,
  launchRealApp,
  cleanupRealSync,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const REPORT_REF = 'syncvault-42';
const REPORT_KEY = 'mrk_syncvault_e2eE2Ee2eE2Ee2eE2Ee2eE2E';

interface Received {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

let dirs: RealSyncDirs;
let app: ElectronApplication;
let page: Page;
let server: http.Server;
let received: Received[];

test.describe('Error report', () => {
  test.setTimeout(90_000);

  test.beforeEach(async () => {
    received = [];
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        received.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        res.writeHead(201, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ id: 'e2e-uuid', ref: REPORT_REF, status: 'received' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    dirs = makeRealSyncDirs('sv-error-report');
    ({ app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_REPORT_URL: `http://127.0.0.1:${port}`,
      SYNCVAULT_REPORT_KEY: REPORT_KEY,
    }));
  });

  test.afterEach(async () => {
    await app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanupRealSync(dirs);
  });

  test('31.1 · Hilfe → send: the intake gets an mrd-report-1 form, the app shows its ref', async () => {
    const token = await page.evaluate(() => window.syncvault.service.getAuthToken());
    expect(token, 'the embedded service hands out a token').toBeTruthy();

    await page.keyboard.press('Control+8');
    await expect(page.getByTestId('page-help')).toBeVisible();
    await page.getByTestId('help-report-open').click();

    const dialog = page.getByRole('dialog', { name: 'Fehler an den Entwickler schicken' });
    await expect(dialog).toBeVisible();
    // The service items come from the real embedded service.
    await expect(dialog.getByLabel(/Letzte Läufe/)).toBeEnabled();
    await expect(dialog.getByLabel(/Programminfo/)).toBeChecked();

    const description = 'E2E: Das Update bricht mit einer Meldung ab.';
    await dialog.getByLabel(/Was ist passiert/).fill(description);
    await dialog.getByLabel(/Antwort an/).fill('tester@example.org');
    // The preview is the report itself: same fields, report key masked.
    const preview = dialog.getByRole('region', { name: /wie sie gesendet wird/ });
    await expect(preview).toContainText(`title: ${description}`);
    await expect(preview).toContainText('---- Kontext (automatisch) ----');
    await expect(preview).not.toContainText(REPORT_KEY);
    const send = dialog.getByRole('button', { name: 'Senden' });
    await expect(send).toBeDisabled();
    await dialog.getByLabel(/Ich habe geprüft/).check();
    const previewText = (await preview.textContent()) ?? '';
    await send.click();

    await expect(dialog.getByRole('status')).toContainText(REPORT_REF);

    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request!.method).toBe('POST');
    expect(request!.url).toBe('/v1/reports');
    const contentType = String(request!.headers['content-type']);
    expect(contentType).toMatch(/^multipart\/form-data; boundary=/);
    // Node's own multipart parser reads the form back.
    const form = await new Response(new Uint8Array(request!.body), {
      headers: { 'content-type': contentType },
    }).formData();
    expect(form.get('protocol')).toBe('mrd-report-1');
    expect(form.get('product')).toBe('syncvault');
    expect(form.get('credential')).toBe(REPORT_KEY);
    expect(String(form.get('install_id'))).toMatch(/^[0-9a-f-]{36}$/);
    expect(form.get('kind')).toBe('bug');
    expect(form.get('title')).toBe(description);
    expect(String(form.get('description'))).toContain(
      `${description}\n\n---- Kontext (automatisch) ----`,
    );
    expect(previewText).toContain(String(form.get('description')));
    expect(form.get('app_version')).toMatch(/^\d+\.\d+\.\d+/);
    expect(form.get('component')).toBe('app');
    expect(form.get('contact_email')).toBe('tester@example.org');
    const attachment = form.get('attachment') as File;
    expect(attachment.name).toBe('syncvault-bericht.txt');
    const text = await attachment.text();
    expect(text).toContain('(meta)');
    expect(text).toContain('(recent-runs)');
    // The service's bearer token never leaves the machine.
    expect(request!.body.toString('utf8')).not.toContain(token!);
  });
});
