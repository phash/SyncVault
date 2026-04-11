// ---------------------------------------------------------------------------
// SyncVault — WorkflowStepSchema Tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { WorkflowStepSchema } from './workflow-schemas.js';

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

  describe('compare', () => {
    it('accepts a valid compare step', () => {
      const step = {
        id: 's1',
        type: 'compare',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  describe('email', () => {
    it('accepts a valid email step', () => {
      const step = {
        id: 's1',
        type: 'email',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  describe('encrypt', () => {
    it('accepts a valid encrypt step', () => {
      const step = {
        id: 's1',
        type: 'encrypt',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
  });

  describe('version-backup', () => {
    it('accepts a valid version-backup step', () => {
      const step = {
        id: 's1',
        type: 'version-backup',
        config: {},
        retryCount: 0,
        retryDelayMs: 0,
      };
      expect(() => WorkflowStepSchema.parse(step)).not.toThrow();
    });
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
      'compare',
      'encrypt',
      'version-backup',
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
