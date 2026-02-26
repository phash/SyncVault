// ---------------------------------------------------------------------------
// SyncVault Showcase — Screenshot & PDF Generation Script
// ---------------------------------------------------------------------------
// 1. Start Vite dev server
// 2. Launch Playwright Chromium
// 3. Take screenshots of all pages
// 4. Generate German PDF manual with PDFKit
// ---------------------------------------------------------------------------

import { chromium } from 'playwright';
import { createServer } from 'vite';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const screenshotDir = path.resolve(rootDir, 'screenshots');
const outputDir = path.resolve(rootDir, 'output');

// Ensure directories exist
fs.mkdirSync(screenshotDir, { recursive: true });
fs.mkdirSync(outputDir, { recursive: true });

// ---------------------------------------------------------------------------
// Step 1: Start Vite dev server
// ---------------------------------------------------------------------------

console.log('[1/4] Starting Vite dev server...');

const server = await createServer({
  root: rootDir,
  server: {
    port: 4173,
    strictPort: true,
  },
  logLevel: 'warn',
});

await server.listen();
const baseUrl = 'http://localhost:4173';
console.log(`  Vite dev server running at ${baseUrl}`);

// ---------------------------------------------------------------------------
// Step 2: Launch Playwright
// ---------------------------------------------------------------------------

console.log('[2/4] Launching Playwright Chromium...');

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1200, height: 800 },
  locale: 'de-DE',
  deviceScaleFactor: 1,
});

const page = await context.newPage();

// Helper to wait for page to settle
async function waitForContent(timeout = 3000): Promise<void> {
  await page.waitForTimeout(500);
  try {
    await page.waitForSelector('.sv-page', { timeout });
  } catch {
    // Page might use different structure
  }
  await page.waitForTimeout(300);
}

async function screenshot(name: string): Promise<string> {
  const filePath = path.join(screenshotDir, `${name}.png`);
  await page.screenshot({ path: filePath, fullPage: false });
  console.log(`  Screenshot: ${name}.png`);
  return filePath;
}

// ---------------------------------------------------------------------------
// Step 3: Take screenshots
// ---------------------------------------------------------------------------

console.log('[3/4] Taking screenshots...');

const screenshots: Array<{ name: string; file: string; title: string; desc: string }> = [];

// -- Dashboard --
await page.goto(`${baseUrl}/#dashboard`);
await waitForContent();
screenshots.push({
  name: '01-dashboard',
  file: await screenshot('01-dashboard'),
  title: 'Dashboard',
  desc: 'Das Dashboard zeigt eine Ubersicht uber aktive Jobs, den letzten Lauf, heutige Fehler und die Gesamtzahl synchronisierter Dateien. Der Bereich "Letzte Aktivitat" listet die neuesten Laufe auf, wahrend "Schnellstart" das sofortige Ausfuhren favorisierter Jobs ermoglicht.',
});

// -- Jobs list --
await page.goto(`${baseUrl}/#jobs`);
await waitForContent();
screenshots.push({
  name: '02-jobs',
  file: await screenshot('02-jobs'),
  title: 'Job-Ubersicht',
  desc: 'Die Job-Ubersicht zeigt alle konfigurierten Backup- und Synchronisations-Jobs in einer Tabelle. Die Toolbar bietet eine Suchfunktion, Filter (Alle/Aktiv/Deaktiviert) und den Button zum Erstellen neuer Jobs. Spaltenuberschriften sind sortierbar. Tastaturkurzel: Pfeiltasten fur Navigation, Enter zum Bearbeiten, Leertaste zum Ausfuhren, Entf zum Loschen.',
});

// -- Job Editor Step 1 --
await page.goto(`${baseUrl}/#job-editor`);
await waitForContent();
// Fill in name and select backup type
try {
  await page.fill('#job-name', 'Tagliches Foto-Backup');
  await page.fill('#job-description', 'Sichert alle Fotos taglich um 02:00 Uhr.');
  // Click the first type card (Backup)
  const typeCards = page.locator('.sv-type-card');
  if (await typeCards.count() > 0) {
    await typeCards.first().click();
  }
  await page.waitForTimeout(200);
} catch {
  // Form elements might not be immediately available
}
screenshots.push({
  name: '03-editor-step1',
  file: await screenshot('03-editor-step1'),
  title: 'Job-Editor: Schritt 1 - Job-Typ',
  desc: 'Im ersten Schritt des Job-Assistenten wahlen Sie den Namen, eine optionale Beschreibung und den Typ des Jobs: Backup (einseitige Kopie), Einweg-Sync (Spiegelung mit Loschungen) oder Bidirektional (beidseitige Synchronisation).',
});

// -- Job Editor Step 2 --
try {
  await page.click('.sv-btn--primary:has-text("Weiter")');
  await page.waitForTimeout(300);
  // Fill in paths
  const sourcePath = page.locator('#source-path');
  if (await sourcePath.isVisible()) {
    await sourcePath.fill('C:\\Users\\Max\\Bilder');
  }
  const destPath = page.locator('#destination-path');
  if (await destPath.isVisible()) {
    await destPath.fill('E:\\Backup\\Fotos');
  }
  await page.waitForTimeout(200);
} catch {
  // Navigation might fail
}
screenshots.push({
  name: '04-editor-step2',
  file: await screenshot('04-editor-step2'),
  title: 'Job-Editor: Schritt 2 - Quelle & Ziel',
  desc: 'Schritt 2 definiert die Quell- und Zielstandorte. Unterstutzt werden lokale Ordner, FTP- und SFTP-Server. Fur lokale Pfade steht ein "Durchsuchen"-Button zur Verfugung. Bei FTP/SFTP werden Host, Port, Benutzername und Passwort konfiguriert.',
});

// -- Job Editor Step 3 --
try {
  await page.click('.sv-btn--primary:has-text("Weiter")');
  await page.waitForTimeout(300);
  // Enable schedule trigger if not already
  const scheduleCb = page.locator('.sv-trigger-item').first().locator('input[type="checkbox"]');
  if (await scheduleCb.isVisible() && !(await scheduleCb.isChecked())) {
    await scheduleCb.check();
    await page.waitForTimeout(200);
  }
} catch {
  // Navigation might fail
}
screenshots.push({
  name: '05-editor-step3',
  file: await screenshot('05-editor-step3'),
  title: 'Job-Editor: Schritt 3 - Ausloser',
  desc: 'Im dritten Schritt konfigurieren Sie, wann der Job automatisch ausgefuhrt wird. Verfugbare Ausloser: Zeitplan (Cron-Ausdruck), Dateiuberwachung, Laufwerksverbindung, Systemstart oder nur manuell. Mehrere Ausloser konnen gleichzeitig aktiv sein.',
});

// -- Job Editor Step 4 --
try {
  await page.click('.sv-btn--primary:has-text("Weiter")');
  await page.waitForTimeout(300);
  // Fill in some filter patterns
  const includeInput = page.locator('#include-patterns');
  if (await includeInput.isVisible()) {
    await includeInput.fill('*.jpg, *.png, *.raw');
  }
  const excludeInput = page.locator('#exclude-patterns');
  if (await excludeInput.isVisible()) {
    await excludeInput.fill('Thumbs.db, .picasa*');
  }
  await page.waitForTimeout(200);
} catch {
  // Navigation might fail
}
screenshots.push({
  name: '06-editor-step4',
  file: await screenshot('06-editor-step4'),
  title: 'Job-Editor: Schritt 4 - Filter & Optionen',
  desc: 'Schritt 4 bietet Feineinstellungen: Einschluss-/Ausschlussmuster fur Dateitypen, Grossenbeschrankungen, Konfliktstrategie (Neuere gewinnt, Quelle gewinnt, Manuell), Wiederholungsversuche, Versionierung und das Loschen verwaister Dateien.',
});

// -- Job Editor Step 5 --
try {
  await page.click('.sv-btn--primary:has-text("Weiter")');
  await page.waitForTimeout(300);
} catch {
  // Navigation might fail
}
screenshots.push({
  name: '07-editor-step5',
  file: await screenshot('07-editor-step5'),
  title: 'Job-Editor: Schritt 5 - Zusammenfassung',
  desc: 'Die Zusammenfassung zeigt alle konfigurierten Einstellungen vor dem Speichern: Name, Typ, Quelle, Ziel, Ausloser, Filter und Optionen. Uber "Zuruck" konnen einzelne Schritte korrigiert werden.',
});

// -- Logs --
await page.goto(`${baseUrl}/#logs`);
await waitForContent();
screenshots.push({
  name: '08-logs',
  file: await screenshot('08-logs'),
  title: 'Verlauf (Logs)',
  desc: 'Die Verlaufsseite zeigt alle bisherigen Laufe in einer paginierten Tabelle. Filter nach Job, Status und Datumsbereich sind verfugbar. Durch Klick auf eine Zeile offnet sich das Detailpanel mit Statistiken und Fehlermeldungen. CSV-Export ist ebenfalls moglich.',
});

// -- Settings: General --
await page.goto(`${baseUrl}/#settings`);
await waitForContent();
screenshots.push({
  name: '09-settings-general',
  file: await screenshot('09-settings-general'),
  title: 'Einstellungen: Allgemein',
  desc: 'Im Tab "Allgemein" wahlen Sie die Sprache (Deutsch/Englisch) und das Erscheinungsbild (Hell/Dunkel/Systemstandard). Alle Anderungen werden nach Klick auf "Speichern" sofort ubernommen.',
});

// -- Settings: Service --
try {
  const serviceTab = page.locator('#settings-tab-service');
  if (await serviceTab.isVisible()) {
    await serviceTab.click();
    await page.waitForTimeout(300);
  }
} catch {
  // Tab might not be available
}
screenshots.push({
  name: '10-settings-service',
  file: await screenshot('10-settings-service'),
  title: 'Einstellungen: Dienst',
  desc: 'Der Tab "Dienst" zeigt den aktuellen Service-Status und bietet Buttons zum Starten, Stoppen und Neustarten des Hintergrunddienstes. Die Option "Beim Systemstart ausfuhren" konfiguriert den Autostart.',
});

// -- Settings: Notifications --
try {
  const notifTab = page.locator('#settings-tab-notifications');
  if (await notifTab.isVisible()) {
    await notifTab.click();
    await page.waitForTimeout(300);
  }
} catch {
  // Tab might not be available
}
screenshots.push({
  name: '11-settings-notifications',
  file: await screenshot('11-settings-notifications'),
  title: 'Einstellungen: Benachrichtigungen',
  desc: 'Unter "Benachrichtigungen" aktivieren Sie Desktop-Benachrichtigungen und optionale E-Mail-Benachrichtigungen. Bei aktivierter E-Mail-Option erscheinen SMTP-Konfigurationsfelder (Host, Port, Benutzer, Passwort, Empfanger) und ein Test-Button.',
});

// -- Settings: About --
try {
  const aboutTab = page.locator('#settings-tab-about');
  if (await aboutTab.isVisible()) {
    await aboutTab.click();
    await page.waitForTimeout(300);
  }
} catch {
  // Tab might not be available
}
screenshots.push({
  name: '12-settings-about',
  file: await screenshot('12-settings-about'),
  title: 'Einstellungen: Info',
  desc: 'Der Info-Tab zeigt Versionsnummer, Links zur Webseite und zum Quellcode-Repository sowie die Lizenzinformationen der Anwendung.',
});

// -- Compare View --
await page.goto(`${baseUrl}/#compare`);
await waitForContent();
screenshots.push({
  name: '13-compare',
  file: await screenshot('13-compare'),
  title: 'Vergleichsansicht',
  desc: 'Die Vergleichsansicht zeigt den geplanten Synchronisationsvorgang als aufgeteilte Baumansicht (Quelle links, Ziel rechts). Dateien sind farbcodiert: Grun = Neu, Gelb = Geandert, Rot = Wird geloscht, Grau = Unverandert, Blau = Konflikt. Einzelne Dateien konnen per Checkbox ausgeschlossen werden.',
});

// -- Undo --
await page.goto(`${baseUrl}/#undo`);
await waitForContent();
screenshots.push({
  name: '14-undo',
  file: await screenshot('14-undo'),
  title: 'Wiederherstellen (Undo)',
  desc: 'Die Wiederherstellungsseite listet alle ruckgangig machbaren Operationen: uberschriebene und geloschte Dateien. Einzelne oder mehrere Dateien konnen gleichzeitig wiederhergestellt werden. Im unteren Bereich konfigurieren Sie die automatische Bereinigung (Maximalalter und -grosse).',
});

console.log(`  ${screenshots.length} screenshots taken.`);

// ---------------------------------------------------------------------------
// Step 4: Generate PDF Manual
// ---------------------------------------------------------------------------

console.log('[4/4] Generating PDF manual...');

// Dynamic import pdfkit
const PDFDocument = (await import('pdfkit')).default;

const pdfPath = path.join(outputDir, 'SyncVault-Handbuch.pdf');
const doc = new PDFDocument({
  size: 'A4',
  margins: { top: 60, bottom: 60, left: 60, right: 60 },
  info: {
    Title: 'SyncVault - Benutzerhandbuch',
    Author: 'SyncVault Team',
    Subject: 'Benutzerhandbuch fur SyncVault File Backup & Sync',
  },
  autoFirstPage: false,
});

const writeStream = fs.createWriteStream(pdfPath);
doc.pipe(writeStream);

// -- Fonts --
const fontRegular = 'Helvetica';
const fontBold = 'Helvetica-Bold';

// -- Colors --
const colorPrimary = '#1a1c1e';
const colorSecondary = '#4a5568';
const colorAccent = '#0078d4';
const colorMuted = '#718096';
const colorBg = '#f0f2f4';

let pageNumber = 0;

function addPage(): void {
  doc.addPage();
  pageNumber++;
}

function addFooter(): void {
  doc.font(fontRegular).fontSize(9).fillColor(colorMuted);
  doc.text(
    `SyncVault Benutzerhandbuch v0.1.0  |  Seite ${pageNumber}`,
    60,
    doc.page.height - 40,
    { align: 'center', width: doc.page.width - 120 },
  );
}

// ---- Title Page ----
addPage();

doc.rect(0, 0, doc.page.width, doc.page.height).fill(colorBg);

const titleY = 200;
doc.font(fontBold).fontSize(42).fillColor(colorAccent);
doc.text('SyncVault', 60, titleY, { align: 'center', width: doc.page.width - 120 });

doc.font(fontRegular).fontSize(18).fillColor(colorPrimary);
doc.text('Benutzerhandbuch', 60, titleY + 60, { align: 'center', width: doc.page.width - 120 });

doc.font(fontRegular).fontSize(14).fillColor(colorSecondary);
doc.text('Version 0.1.0', 60, titleY + 100, { align: 'center', width: doc.page.width - 120 });

doc.font(fontRegular).fontSize(12).fillColor(colorMuted);
doc.text('Datei-Backup & Synchronisation fur Windows', 60, titleY + 140, {
  align: 'center',
  width: doc.page.width - 120,
});

doc.font(fontRegular).fontSize(10).fillColor(colorMuted);
doc.text(
  `Erstellt am ${new Date().toLocaleDateString('de-DE', { year: 'numeric', month: 'long', day: 'numeric' })}`,
  60,
  titleY + 200,
  { align: 'center', width: doc.page.width - 120 },
);

// ---- Table of Contents ----
addPage();
addFooter();

doc.font(fontBold).fontSize(24).fillColor(colorPrimary);
doc.text('Inhaltsverzeichnis', 60, 60);

doc.moveDown(1.5);
doc.font(fontRegular).fontSize(13).fillColor(colorSecondary);

const tocEntries = [
  { chapter: '1', title: 'Dashboard', page: '3' },
  { chapter: '2', title: 'Job-Ubersicht', page: '4' },
  { chapter: '3', title: 'Job-Editor (5-Schritte-Assistent)', page: '5' },
  { chapter: '3.1', title: 'Schritt 1: Job-Typ & Name', page: '5' },
  { chapter: '3.2', title: 'Schritt 2: Quelle & Ziel', page: '6' },
  { chapter: '3.3', title: 'Schritt 3: Ausloser', page: '7' },
  { chapter: '3.4', title: 'Schritt 4: Filter & Optionen', page: '8' },
  { chapter: '3.5', title: 'Schritt 5: Zusammenfassung', page: '9' },
  { chapter: '4', title: 'Verlauf (Logs)', page: '10' },
  { chapter: '5', title: 'Einstellungen', page: '11' },
  { chapter: '5.1', title: 'Allgemein', page: '11' },
  { chapter: '5.2', title: 'Dienst', page: '12' },
  { chapter: '5.3', title: 'Benachrichtigungen', page: '13' },
  { chapter: '5.4', title: 'Info', page: '14' },
  { chapter: '6', title: 'Vergleichsansicht', page: '15' },
  { chapter: '7', title: 'Wiederherstellen (Undo)', page: '16' },
];

for (const entry of tocEntries) {
  const indent = entry.chapter.includes('.') ? 20 : 0;
  const weight = entry.chapter.includes('.') ? fontRegular : fontBold;
  doc.font(weight).text(`${entry.chapter}  ${entry.title}`, 60 + indent, undefined, {
    continued: false,
  });
  doc.moveDown(0.3);
}

// ---- Chapter Pages ----
for (const shot of screenshots) {
  addPage();
  addFooter();

  // Chapter title
  doc.font(fontBold).fontSize(22).fillColor(colorAccent);
  doc.text(shot.title, 60, 60);

  // Description
  doc.moveDown(0.8);
  doc.font(fontRegular).fontSize(11).fillColor(colorSecondary);
  doc.text(shot.desc, 60, undefined, { width: doc.page.width - 120, lineGap: 3 });

  // Screenshot image
  doc.moveDown(1);
  const imgY = doc.y;
  const maxImgWidth = doc.page.width - 120;
  const maxImgHeight = doc.page.height - imgY - 80;

  try {
    if (fs.existsSync(shot.file)) {
      // Calculate dimensions to fit
      const imgWidth = Math.min(maxImgWidth, 520);
      const imgHeight = Math.min(maxImgHeight, 347); // 1200:800 aspect ratio

      doc.image(shot.file, 60, imgY, {
        fit: [imgWidth, imgHeight],
        align: 'center',
      });

      // Border around image
      doc.rect(60, imgY, imgWidth, imgHeight).lineWidth(0.5).strokeColor('#cccccc').stroke();
    }
  } catch (e) {
    doc.font(fontRegular).fontSize(10).fillColor(colorMuted);
    doc.text(`[Screenshot: ${shot.name}]`, 60, imgY);
  }
}

// ---- Keyboard Shortcuts Appendix ----
addPage();
addFooter();

doc.font(fontBold).fontSize(22).fillColor(colorAccent);
doc.text('Anhang: Tastaturkurzel', 60, 60);

doc.moveDown(1);
doc.font(fontRegular).fontSize(11).fillColor(colorSecondary);

const shortcuts = [
  ['Strg+1', 'Dashboard offnen'],
  ['Strg+2', 'Jobs offnen'],
  ['Strg+3', 'Verlauf offnen'],
  ['Strg+4', 'Einstellungen offnen'],
  ['Strg+5', 'Wiederherstellen offnen'],
  ['Pfeil hoch/runter', 'Zeile in Tabelle navigieren'],
  ['Enter', 'Job bearbeiten (in Job-Tabelle)'],
  ['Leertaste', 'Job ausfuhren (in Job-Tabelle)'],
  ['Entf', 'Job loschen (in Job-Tabelle)'],
  ['Pos1', 'Erste Zeile auswahlen'],
  ['Ende', 'Letzte Zeile auswahlen'],
  ['Tab', 'Zum nachsten Feld springen'],
  ['Pfeil links/rechts', 'Ordner auf-/zuklappen (Vergleichsansicht)'],
];

for (const [key, action] of shortcuts) {
  doc.font(fontBold).fontSize(11).fillColor(colorPrimary);
  doc.text(`${key}`, 60, undefined, { continued: true, width: 180 });
  doc.font(fontRegular).fillColor(colorSecondary);
  doc.text(`  ${action}`);
  doc.moveDown(0.2);
}

// Finalize PDF
doc.end();

await new Promise<void>((resolve, reject) => {
  writeStream.on('finish', resolve);
  writeStream.on('error', reject);
});

console.log(`  PDF generated: ${pdfPath}`);

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

await browser.close();
await server.close();

console.log('\nDone! All screenshots and PDF generated successfully.');
console.log(`  Screenshots: ${screenshotDir}`);
console.log(`  PDF: ${pdfPath}`);
