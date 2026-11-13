// ---------------------------------------------------------------------------
// SyncVault — WorkflowStepSchema Tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { WorkflowStepSchema, findWorkflowCycle } from './workflow-schemas.js';

describe('WorkflowStepSchema', () => {
  describe('delete-condition', () => {
    it('rejects nameRegex longer than 100 characters', () => {
      const step = {
        id: 's1',
        type: 'delete-condition',
        config: { nameRegex: 'a'.repeat(101) },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('accepts a valid delete-condition step', () => {
      const step = {
        id: 's1',
        type: 'delete-condition',
        config: { nameRegex: '^tmp_.*\\.log$' },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });

    it('accepts a delete-condition step with no nameRegex', () => {
      const step = {
        id: 's1',
        type: 'delete-condition',
        config: { olderThanDays: 30 },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });

    it('accepts a delete-condition step with empty config', () => {
      const step = {
        id: 's1',
        type: 'delete-condition',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  describe('wait', () => {
    it('rejects waitMinutes greater than 1440 (24 h)', () => {
      const step = {
        id: 's1',
        type: 'wait',
        config: { waitMinutes: 99999 },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('rejects negative waitMinutes', () => {
      const step = {
        id: 's1',
        type: 'wait',
        config: { waitMinutes: -1 },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('accepts waitMinutes = 1440', () => {
      const step = {
        id: 's1',
        type: 'wait',
        config: { waitMinutes: 1440 },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });

    it('accepts waitMinutes = 0', () => {
      const step = {
        id: 's1',
        type: 'wait',
        config: { waitMinutes: 0 },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });

    it('accepts wait step with default config (no waitMinutes)', () => {
      const step = {
        id: 's1',
        type: 'wait',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  describe('source', () => {
    it('rejects UNC path', () => {
      const step = {
        id: 's1',
        type: 'source',
        config: { path: '\\\\server\\share' },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('accepts a valid absolute path', () => {
      const step = {
        id: 's1',
        type: 'source',
        config: { path: 'C:\\Users\\test\\Documents' },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });

    it('accepts source step with no path (empty config)', () => {
      const step = {
        id: 's1',
        type: 'source',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  describe('destination', () => {
    it('rejects UNC path', () => {
      const step = {
        id: 's1',
        type: 'destination',
        config: { path: '\\\\server\\share' },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('accepts a valid absolute path', () => {
      const step = {
        id: 's1',
        type: 'destination',
        config: { path: 'C:\\Backups\\2025' },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  describe('pack', () => {
    it('rejects archiveName longer than 255 characters', () => {
      const step = {
        id: 's1',
        type: 'pack',
        config: {
          destDir: 'C:\\Users\\test\\Documents',
          archiveName: 'a'.repeat(256),
        },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('accepts a valid pack step', () => {
      const step = {
        id: 's1',
        type: 'pack',
        config: {
          destDir: 'C:\\Backups',
          archiveName: 'my-archive',
          format: 'zip',
        },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });

    // Security review 2026-11-13 #5: `path.join(destDir, name + ext)` with
    // `../../Users/x/evil` wrote the archive outside the validated folder.
    describe('archive name stays a plain file name', () => {
      const packStep = (config: Record<string, unknown>) => ({
        id: 's1',
        type: 'pack',
        config: { destDir: 'C:\\Backups', ...config },
        retryCount: 0,
        retryDelayMs: 0,
      });
      const bad = [
        '../../Users/x/evil',
        '..\\..\\evil',
        'sub/name',
        'sub\\name',
        '..',
        '.',
        'C:evil',
        'C:\\evil',
        'evil\u0000',
        'line\nbreak',
        '',
        '   ',
      ];
      for (const field of ['archiveName', 'outputName'] as const) {
        for (const name of bad) {
          it(`rejects ${field} ${JSON.stringify(name)}`, () => {
            expect(WorkflowStepSchema.safeParse(packStep({ [field]: name })).success).toBe(false);
          });
        }
        it(`accepts a plain ${field} with dots and spaces`, () => {
          expect(
            WorkflowStepSchema.safeParse(packStep({ [field]: 'Sicherung 2026.11 v2' })).success,
          ).toBe(true);
        });
      }
    });

    it('accepts pack step with empty config', () => {
      const step = {
        id: 's1',
        type: 'pack',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  describe('retry limits', () => {
    it('rejects retryCount > 10', () => {
      const step = {
        id: 's1',
        type: 'delete',
        config: {},
        retryCount: 11,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('accepts retryCount = 10', () => {
      const step = {
        id: 's1',
        type: 'delete',
        config: {},
        retryCount: 10,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });

    it('rejects negative retryCount', () => {
      const step = {
        id: 's1',
        type: 'delete',
        config: {},
        retryCount: -1,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('rejects retryDelayMs greater than 10 minutes', () => {
      const step = {
        id: 's1',
        type: 'delete',
        config: {},
        retryCount: 0,
        retryDelayMs: 10 * 60 * 1000 + 1,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('accepts retryDelayMs = 10 minutes exactly', () => {
      const step = {
        id: 's1',
        type: 'delete',
        config: {},
        retryCount: 0,
        retryDelayMs: 10 * 60 * 1000,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });

    it('rejects negative retryDelayMs', () => {
      const step = {
        id: 's1',
        type: 'delete',
        config: {},
        retryCount: 0,
        retryDelayMs: -1,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });
  });

  describe('copy', () => {
    it('accepts a valid copy step', () => {
      const step = {
        id: 's1',
        type: 'copy',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  describe('move', () => {
    it('accepts a valid move step', () => {
      const step = {
        id: 's1',
        type: 'move',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  describe('filter', () => {
    it('accepts a valid filter step', () => {
      const step = {
        id: 's1',
        type: 'filter',
        config: { include: '*.txt', exclude: '*.tmp' },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });

    it('rejects minSize greater than Number.MAX_SAFE_INTEGER', () => {
      const step = {
        id: 's1',
        type: 'filter',
        config: { minSize: Number.MAX_SAFE_INTEGER + 1 },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('rejects maxSize greater than Number.MAX_SAFE_INTEGER', () => {
      const step = {
        id: 's1',
        type: 'filter',
        config: { maxSize: Number.MAX_SAFE_INTEGER + 1 },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('rejects negative minSize', () => {
      const step = {
        id: 's1',
        type: 'filter',
        config: { minSize: -1 },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('accepts minSize = Number.MAX_SAFE_INTEGER', () => {
      const step = {
        id: 's1',
        type: 'filter',
        config: { minSize: Number.MAX_SAFE_INTEGER },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  // B4 (audit v0.4.2): the compare / email / encrypt / version-backup step
  // types have been removed from the discriminated union. Their stub
  // executor branches did nothing and misled users (especially `encrypt`,
  // which implied encryption-at-rest that wasn't happening). The tests
  // below are the regression guards against accidentally re-introducing
  // them without a real implementation.
  describe('B4: removed stub step types are rejected', () => {
    for (const type of ['compare', 'encrypt', 'version-backup', 'email']) {
      it(`rejects the removed '${type}' step type`, () => {
        const step = {
          id: 's1',
          type,
          config: {},
          retryCount: 0,
          retryDelayMs: 0,
        };
        expect(() => WorkflowStepSchema.parse(step)).toThrow();
      });
    }
  });

  describe('unknown type', () => {
    it('rejects an unknown step type', () => {
      const step = {
        id: 's1',
        type: 'unknown-type',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });
  });

  // -----------------------------------------------------------------------
  // CODE-C4-GAP (v0.2.2): the discriminated-union members are now `.strict()`
  //
  // Before v0.2.2 only the inner `*ConfigSchema` objects used `.strict()`;
  // the outer member (carrying `id`, `type`, `config`, `retryCount`,
  // `retryDelayMs`) defaulted to stripping unknown keys. An attacker with
  // a valid auth token could piggy-back extra top-level fields into a
  // workflow step payload and they would silently disappear instead of
  // producing a 400.
  //
  // These tests lock in both halves — unknown top-level keys AND unknown
  // inner config keys must be rejected for every variant.
  // -----------------------------------------------------------------------

  describe('CODE-C4 / CODE-C4-GAP: .strict() rejects unknown keys', () => {
    // Helper: a minimal valid payload for every step variant that takes an
    // empty-or-defaultable config. The few variants that need specific
    // inner fields (e.g. wait.waitMinutes, delete-condition.nameRegex)
    // are covered by additional cases below.
    const baseValid = (type: string, config: Record<string, unknown> = {}) => ({
      id: 'step-1',
      type,
      config,
      retryCount: 0,
      retryDelayMs: 0,
    });

    const variantsWithDefaultableConfig = [
      'source',
      'destination',
      'copy',
      'move',
      'delete',
      'pack',
    ] as const;

    for (const type of variantsWithDefaultableConfig) {
      it(`rejects an unknown TOP-LEVEL key on a '${type}' step`, () => {
        const step = {
          ...baseValid(type),
          attackerInjected: 'payload',
        };
        expect(() => WorkflowStepSchema.parse(step)).toThrow();
      });

      it(`rejects an unknown CONFIG-level key on a '${type}' step`, () => {
        const step = baseValid(type, {
          attackerInjected: 'payload',
        });
        expect(() => WorkflowStepSchema.parse(step)).toThrow();
      });
    }

    it('rejects an unknown TOP-LEVEL key on a `wait` step', () => {
      const step = {
        id: 'wait-1',
        type: 'wait',
        config: { waitMinutes: 5 },
        retryCount: 0,
        retryDelayMs: 0,
        next: 'hypothetical-followup-step',
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('rejects an unknown CONFIG-level key on a `wait` step', () => {
      const step = {
        id: 'wait-1',
        type: 'wait',
        config: { waitMinutes: 5, bogus: true },
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('rejects an unknown TOP-LEVEL key on a `delete-condition` step', () => {
      const step = {
        id: 'dc-1',
        type: 'delete-condition',
        config: { nameRegex: 'foo.*' },
        retryCount: 0,
        retryDelayMs: 0,
        webhook: 'https://attacker.example.com/callback',
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('rejects an unknown TOP-LEVEL key on a `filter` step', () => {
      const step = {
        id: 'filter-1',
        type: 'filter',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
        onError: 'stop',
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('rejects an unknown TOP-LEVEL key on an `email` step', () => {
      const step = {
        id: 'email-1',
        type: 'email',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
        cc: 'attacker@example.com',
      };
      expect(() => WorkflowStepSchema.parse(step)).toThrow();
    });

    it('accepts a fully-valid copy step with NO extra fields (control)', () => {
      const step = baseValid('copy');
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });
});

// ---------------------------------------------------------------------------
// Sicherung (Task 6) — backup + retention step types
// ---------------------------------------------------------------------------

describe('backup + retention steps', () => {
  const backupStep = {
    id: 'backup-1',
    type: 'backup',
    config: {
      destDir: 'd:\\sicherung',
      nameTemplate: 'meinesicherung_%YYYY%MM%DD',
      packed: true,
      format: '7z',
    },
    retryCount: 3,
    retryDelayMs: 5000,
  };

  it('accepts a backup step', () => {
    expect(WorkflowStepSchema.safeParse(backupStep).success).toBe(true);
  });

  it('rejects an unknown key inside the backup config', () => {
    const bad = { ...backupStep, config: { ...backupStep.config, sneaky: 1 } };
    expect(WorkflowStepSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects an unknown TOP-LEVEL key on a backup step', () => {
    const bad = { ...backupStep, onError: 'stop' };
    expect(WorkflowStepSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects a name template containing a path traversal', () => {
    const bad = { ...backupStep, config: { ...backupStep.config, nameTemplate: '..\\..\\evil' } };
    expect(WorkflowStepSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects an empty name template', () => {
    const bad = { ...backupStep, config: { ...backupStep.config, nameTemplate: '' } };
    expect(WorkflowStepSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects a backup step with no config at all (no silent default)', () => {
    const { config: _config, ...withoutConfig } = backupStep;
    expect(WorkflowStepSchema.safeParse(withoutConfig).success).toBe(false);
  });

  it('defaults packed to true and format to 7z', () => {
    const parsed = WorkflowStepSchema.safeParse({
      ...backupStep,
      config: { destDir: 'd:\\sicherung', nameTemplate: 'sich_%YYYY' },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'backup') {
      expect(parsed.data.config.packed).toBe(true);
      expect(parsed.data.config.format).toBe('7z');
    }
  });

  it('accepts a retention step and defaults keepCount to 0', () => {
    const parsed = WorkflowStepSchema.safeParse({
      id: 'retention-1',
      type: 'retention',
      config: { destDir: 'd:\\sicherung' },
      retryCount: 0,
      retryDelayMs: 5000,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'retention') {
      expect(parsed.data.config.keepCount).toBe(0);
    }
  });

  it('rejects a keepCount beyond 999', () => {
    expect(
      WorkflowStepSchema.safeParse({
        id: 'retention-1',
        type: 'retention',
        config: { destDir: 'd:\\sicherung', keepCount: 1000 },
        retryCount: 0,
        retryDelayMs: 5000,
      }).success,
    ).toBe(false);
  });

  it('rejects an unknown key inside the retention config', () => {
    expect(
      WorkflowStepSchema.safeParse({
        id: 'retention-1',
        type: 'retention',
        config: { destDir: 'd:\\sicherung', keepCount: 3, alsoDelete: true },
        retryCount: 0,
        retryDelayMs: 5000,
      }).success,
    ).toBe(false);
  });
});

// CORE-10: a cycle used to be accepted at save time and then executed as a
// green no-op — the steps on it were never started, and an all-cyclic
// workflow reported success having done nothing at all.
describe('findWorkflowCycle (CORE-10)', () => {
  const steps = (ids: string[]) => ids.map((id) => ({ id }));
  const edge = (from: string, to: string) => ({ from, to });

  it('returns null for an acyclic graph, including diamonds', () => {
    expect(
      findWorkflowCycle(steps(['a', 'b', 'c', 'd']), [
        edge('a', 'b'),
        edge('a', 'c'),
        edge('b', 'd'),
        edge('c', 'd'),
      ]),
    ).toBeNull();
  });

  it('returns null for a graph without edges', () => {
    expect(findWorkflowCycle(steps(['a']), [])).toBeNull();
  });

  it('names the steps of a two-step cycle', () => {
    expect(findWorkflowCycle(steps(['a', 'b']), [edge('a', 'b'), edge('b', 'a')])?.sort()).toEqual([
      'a',
      'b',
    ]);
  });

  it('finds a cycle hanging off an acyclic root', () => {
    const cycle = findWorkflowCycle(steps(['s', 'c', 'w']), [
      edge('s', 'c'),
      edge('c', 'w'),
      edge('w', 'c'),
    ]);
    expect(cycle?.sort()).toEqual(['c', 'w']);
  });

  it('treats a self-loop as a cycle', () => {
    expect(findWorkflowCycle(steps(['a']), [edge('a', 'a')])).toEqual(['a']);
  });

  it('ignores edges that name unknown steps', () => {
    expect(findWorkflowCycle(steps(['a']), [edge('a', 'ghost'), edge('ghost', 'a')])).toBeNull();
  });
});
