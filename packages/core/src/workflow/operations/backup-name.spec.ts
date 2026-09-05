import { describe, it, expect } from 'vitest';
import path from 'node:path';
import {
  expandNameTemplate,
  nameTemplatePrefix,
  assertValidNameTemplate,
  resolveArtifactName,
  InvalidNameTemplateError,
  BackupNameExhaustedError,
} from './backup-name.js';

// 2026-09-05T03:00:07 local time — the scenario from the spec.
const AT = new Date(2026, 8, 5, 3, 0, 7);

describe('expandNameTemplate', () => {
  it('expands the full date template from the spec', () => {
    expect(expandNameTemplate('meinesicherung_%YYYY%MM%DD', AT)).toBe('meinesicherung_20260905');
  });

  it('zero-pads every numeric token', () => {
    expect(expandNameTemplate('%YYYY-%MM-%DD_%HH-%mm-%ss', AT)).toBe('2026-09-05_03-00-07');
  });

  it('uses the last two digits for %YY', () => {
    expect(expandNameTemplate('%YY', AT)).toBe('26');
  });

  it('distinguishes %MM (month) from %mm (minute)', () => {
    expect(expandNameTemplate('%MM|%mm', AT)).toBe('09|00');
  });

  it('leaves a template without tokens untouched', () => {
    expect(expandNameTemplate('backup', AT)).toBe('backup');
  });

  it('leaves an unknown percent sequence as a literal', () => {
    expect(expandNameTemplate('100%done_%DD', AT)).toBe('100%done_05');
  });

  it('is not stateful across calls', () => {
    expect(expandNameTemplate('%DD', AT)).toBe('05');
    expect(expandNameTemplate('%DD', AT)).toBe('05');
  });
});

describe('nameTemplatePrefix', () => {
  it('returns the literal part before the first token', () => {
    expect(nameTemplatePrefix('meinesicherung_%YYYY%MM%DD')).toBe('meinesicherung_');
  });

  it('returns the whole template when it contains no token', () => {
    expect(nameTemplatePrefix('backup')).toBe('backup');
  });

  it('returns an empty string when the template starts with a token', () => {
    expect(nameTemplatePrefix('%YYYY_backup')).toBe('');
  });
});

describe('assertValidNameTemplate', () => {
  it('accepts the template from the spec', () => {
    expect(() => assertValidNameTemplate('meinesicherung_%YYYY%MM%DD')).not.toThrow();
  });

  it.each(['<', '>', ':', '"', '/', '\\', '|', '?', '*'])(
    'rejects the forbidden character %s',
    (ch) => {
      expect(() => assertValidNameTemplate(`backup${ch}x`)).toThrow(InvalidNameTemplateError);
    },
  );

  it('rejects a control character', () => {
    expect(() => assertValidNameTemplate('backup\u0001')).toThrow(InvalidNameTemplateError);
  });

  it('rejects an empty or blank template', () => {
    expect(() => assertValidNameTemplate('')).toThrow(InvalidNameTemplateError);
    expect(() => assertValidNameTemplate('   ')).toThrow(InvalidNameTemplateError);
  });

  it('rejects leading or trailing whitespace', () => {
    expect(() => assertValidNameTemplate(' backup')).toThrow(InvalidNameTemplateError);
    expect(() => assertValidNameTemplate('backup ')).toThrow(InvalidNameTemplateError);
  });

  it('rejects a trailing dot', () => {
    expect(() => assertValidNameTemplate('backup.')).toThrow(InvalidNameTemplateError);
  });

  it.each(['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT9'])(
    'rejects the reserved device name %s',
    (name) => {
      expect(() => assertValidNameTemplate(name)).toThrow(InvalidNameTemplateError);
    },
  );

  // W2-14: the check was anchored on the WHOLE template, so `CON.bak` passed.
  // Windows resolves the device from the segment before the first dot (and
  // ignores trailing spaces), so `CON.bak` IS the console device — and
  // `createBackup` appends its own extension on top, making `CON.bak.7z`,
  // which is still the device. A backup written there goes nowhere.
  it.each(['CON.bak', 'con.txt', 'NUL.7z', 'CON .bak', 'LPT9.sicherung'])(
    'rejects the reserved device name in %s, which Windows resolves before the first dot',
    (name) => {
      expect(() => assertValidNameTemplate(name)).toThrow(InvalidNameTemplateError);
    },
  );

  it('accepts a reserved name that is only a prefix of the template', () => {
    expect(() => assertValidNameTemplate('CON%DD')).not.toThrow();
    // …including with an extension-looking suffix, since the first segment
    // is `CON%DD` and expands to `CON05`.
    expect(() => assertValidNameTemplate('CON%DD.bak')).not.toThrow();
    // And an ordinary name that merely starts with those letters.
    expect(() => assertValidNameTemplate('Container.bak')).not.toThrow();
  });

  it('does not treat a path traversal attempt as merely invalid characters', () => {
    expect(() => assertValidNameTemplate('..\\..\\evil')).toThrow(InvalidNameTemplateError);
  });
});

describe('resolveArtifactName', () => {
  const base = {
    destDir: path.join('d:', 'sicherung'),
    expandedName: 'meinesicherung_20260905',
    extension: '.7z',
  };

  it('returns the plain name when nothing is taken', async () => {
    const got = await resolveArtifactName({
      ...base,
      existsOnDisk: () => Promise.resolve(false),
      existsInLedger: () => false,
    });
    expect(got).toBe(path.join(base.destDir, 'meinesicherung_20260905.7z'));
  });

  it('appends _2 when the name exists on disk', async () => {
    const taken = path.join(base.destDir, 'meinesicherung_20260905.7z');
    const got = await resolveArtifactName({
      ...base,
      existsOnDisk: (p) => Promise.resolve(p === taken),
      existsInLedger: () => false,
    });
    expect(got).toBe(path.join(base.destDir, 'meinesicherung_20260905_2.7z'));
  });

  it('appends _2 when the name exists only in the ledger', async () => {
    const taken = path.join(base.destDir, 'meinesicherung_20260905.7z');
    const got = await resolveArtifactName({
      ...base,
      existsOnDisk: () => Promise.resolve(false),
      existsInLedger: (p) => p === taken,
    });
    expect(got).toBe(path.join(base.destDir, 'meinesicherung_20260905_2.7z'));
  });

  it('does not recycle a gap left by a manually deleted archive', async () => {
    // _2 is gone from disk but its ledger row survives — it must stay reserved.
    const ledger = new Set([
      path.join(base.destDir, 'meinesicherung_20260905.7z'),
      path.join(base.destDir, 'meinesicherung_20260905_2.7z'),
    ]);
    const got = await resolveArtifactName({
      ...base,
      existsOnDisk: (p) =>
        Promise.resolve(p === path.join(base.destDir, 'meinesicherung_20260905.7z')),
      existsInLedger: (p) => ledger.has(p),
    });
    expect(got).toBe(path.join(base.destDir, 'meinesicherung_20260905_3.7z'));
  });

  it('supports a directory artifact (empty extension)', async () => {
    const got = await resolveArtifactName({
      ...base,
      extension: '',
      existsOnDisk: () => Promise.resolve(false),
      existsInLedger: () => false,
    });
    expect(got).toBe(path.join(base.destDir, 'meinesicherung_20260905'));
  });

  it('gives up after 999 suffixes instead of searching forever', async () => {
    await expect(
      resolveArtifactName({
        ...base,
        existsOnDisk: () => Promise.resolve(true),
        existsInLedger: () => false,
      }),
    ).rejects.toBeInstanceOf(BackupNameExhaustedError);
  });
});
