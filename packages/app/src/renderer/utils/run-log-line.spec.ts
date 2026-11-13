// Review 2026-11-12 #58: a Sicherung's step and end lines in the run log,
// told in the user's language from their stored code and values. Runs against
// the REAL locale files, so a missing key shows up as the key path.
import { describe, expect, it } from 'vitest';
import i18next, { type TFunction } from 'i18next';
import { LogLevel } from '@syncvault/core';
import type { LogEntry } from '@syncvault/core';
import de from '../i18n/locales/de.json';
import en from '../i18n/locales/en.json';
import es from '../i18n/locales/es.json';
import fr from '../i18n/locales/fr.json';
import itLocale from '../i18n/locales/it.json';
import { runLogLineText } from './run-log-line.js';
import { formatBytes, formatDate } from './format.js';

const LOCALES = { de, en, it: itLocale, fr, es } as const;
type Lang = keyof typeof LOCALES;

async function realT(lng: Lang): Promise<TFunction> {
  const instance = i18next.createInstance();
  await instance.init({
    lng,
    fallbackLng: false,
    resources: { [lng]: { translation: LOCALES[lng] } },
    interpolation: { escapeValue: false },
  });
  return instance.getFixedT(lng);
}

function entry(code: string | null, params: LogEntry['params']): LogEntry {
  return {
    id: 1,
    runId: 'r',
    level: LogLevel.Info,
    message: 'english',
    filePath: null,
    timestamp: 1,
    code,
    params,
  };
}

describe('runLogLineText (#58)', () => {
  it('tells a step start with its position and name', async () => {
    const t = await realT('de');
    expect(
      runLogLineText(
        entry('WF_STEP_STARTED', {
          position: 2,
          total: 3,
          type: 'backup',
          packed: true,
          format: '7z',
        }),
        t,
      ),
    ).toBe('Schritt 2/3 gestartet: Archiv packen (7z)');
  });

  it('tells a step end with its duration', async () => {
    const t = await realT('de');
    expect(
      runLogLineText(
        entry('WF_STEP_FINISHED', { position: 1, total: 3, type: 'source', durationMs: 1500 }),
        t,
      ),
    ).toBe('Schritt 1/3 fertig: Quellordner lesen (2 s)');
  });

  it('names an unpacked backup step as such', async () => {
    const t = await realT('de');
    expect(
      runLogLineText(
        entry('WF_STEP_STARTED', { position: 2, total: 2, type: 'backup', packed: false }),
        t,
      ),
    ).toBe('Schritt 2/2 gestartet: Dateien in den Sicherungsordner kopieren');
  });

  it('tells the end of the run with its status, counts and a readable size', async () => {
    const t = await realT('de');
    const text = runLogLineText(
      entry('WF_RUN_FINISHED', {
        status: 'success',
        filesScanned: 812,
        filesCopied: 810,
        bytes: 4831838208,
      }),
      t,
    );
    expect(text).toContain('Erfolgreich');
    expect(text).toContain('812');
    expect(text).toContain('810');
    expect(text).toContain(formatBytes(4831838208));
    expect(text).not.toContain('4831838208');
  });

  // Review 2026-11-12 #135: the note on a paused run named the end of the
  // pause as an English UTC timestamp; the job card shows local time.
  it('tells a held-back automatic start with the local end of the pause', async () => {
    const t = await realT('de');
    const until = Date.UTC(2026, 10, 14, 16);
    const text = runLogLineText(entry('RUN_HELD_BACK_PAUSED', { until }), t);
    expect(text).toContain(formatDate(until));
    expect(text).toContain('pausiert');
    expect(text).not.toMatch(/\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    expect(runLogLineText(entry('RUN_HELD_BACK_PAUSED', {}), t)).toBeNull();
  });

  // Review of fix run 4: the drive-wait row was the one English line left.
  it('tells the wait for a sleeping drive in German', async () => {
    const t = await realT('de');
    const text = runLogLineText(entry('JOB_DRIVE_WAIT', { volume: 'M:' }), t);
    expect(text).toContain('M:');
    expect(text).toMatch(/Laufwerk/);
    expect(runLogLineText(entry('JOB_DRIVE_WAIT', {}), t)).toBeNull();
  });

  // Review 2026-11-12 #40: a plain job's own lines were English only.
  it("tells a plain job's start, end, pause and error overflow in German", async () => {
    const t = await realT('de');
    expect(runLogLineText(entry('JOB_RUN_STARTED', { job: 'Praxisdaten' }), t)).toContain(
      'Praxisdaten',
    );
    const end = runLogLineText(
      entry('JOB_RUN_FINISHED', {
        status: 'completed',
        resumed: false,
        copied: 120,
        deleted: 0,
        skipped: 3,
      }),
      t,
    );
    expect(end).toContain('120');
    expect(end).toContain('kopiert');
    expect(end).not.toContain('fortgesetzt');
    const resumedFail = runLogLineText(
      entry('JOB_RUN_FINISHED', {
        status: 'failed',
        resumed: true,
        copied: 0,
        deleted: 0,
        skipped: 0,
      }),
      t,
    );
    expect(resumedFail).toContain('fehlgeschlagen');
    expect(resumedFail).toContain('fortgesetzt');
    expect(runLogLineText(entry('JOB_RUN_PAUSED', { copied: 4, remaining: 596 }), t)).toContain(
      '596',
    );
    expect(runLogLineText(entry('FILE_ERRORS_MORE', { count: 101 }), t)).toContain('101');
    // A bad shape keeps the English message.
    expect(runLogLineText(entry('JOB_RUN_FINISHED', { status: 'odd' }), t)).toBeNull();
    expect(runLogLineText(entry('JOB_RUN_STARTED', {}), t)).toBeNull();
  });

  it('leaves every other line alone', async () => {
    const t = await realT('de');
    expect(runLogLineText(entry(null, null), t)).toBeNull();
    expect(runLogLineText(entry('SEVENZIP_NOT_FOUND', null), t)).toBeNull();
    // A coded line whose values are missing keeps the English message.
    expect(runLogLineText(entry('WF_STEP_STARTED', null), t)).toBeNull();
    expect(runLogLineText(entry('WF_RUN_FINISHED', { status: 'success' }), t)).toBeNull();
  });

  it.each(['en', 'it', 'fr', 'es'] as const)('has the three lines in %s', async (lng) => {
    const t = await realT(lng);
    const lines = [
      runLogLineText(entry('WF_STEP_STARTED', { position: 1, total: 2, type: 'source' }), t),
      runLogLineText(
        entry('WF_STEP_FINISHED', { position: 1, total: 2, type: 'source', durationMs: 10 }),
        t,
      ),
      runLogLineText(
        entry('WF_RUN_FINISHED', { status: 'error', filesScanned: 1, filesCopied: 0, bytes: 0 }),
        t,
      ),
      runLogLineText(entry('RUN_HELD_BACK_PAUSED', { until: 1 }), t),
      runLogLineText(entry('JOB_RUN_STARTED', { job: 'x' }), t),
      runLogLineText(
        entry('JOB_RUN_FINISHED', {
          status: 'completed',
          resumed: true,
          copied: 1,
          deleted: 0,
          skipped: 0,
        }),
        t,
      ),
      runLogLineText(entry('JOB_RUN_PAUSED', { copied: 1, remaining: 2 }), t),
      runLogLineText(entry('FILE_ERRORS_MORE', { count: 3 }), t),
    ];
    for (const line of lines) {
      expect(line).not.toBeNull();
      expect(line).not.toMatch(/runLog\.|liveCard\.|jobs\./);
    }
  });
});
