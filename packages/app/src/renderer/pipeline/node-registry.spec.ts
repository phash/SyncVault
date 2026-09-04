// ---------------------------------------------------------------------------
// SyncVault — Pipeline Node Registry Tests
// ---------------------------------------------------------------------------
// Task 7 (Sicherung, decisions a + b):
//  (a) the legacy `pack-action` node must not offer '7z' — packFiles() throws
//      PACK_FORMAT_UNSUPPORTED for it (Task 4). Its schema still accepts a
//      stored '7z' value; only the UI *offer* is removed.
//  (b) the retention node's `destDir` is asymmetric (SET = scope to one
//      folder, EMPTY = prune the whole workflow) and must never be plain:
//      it must not be `required`, and must carry a `hintKey` explaining both
//      states — clearing it is a deliberate widening, not an oversight.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { NODE_REGISTRY, getNodeDefinition } from './node-registry.js';

describe('node-registry — Task 7', () => {
  describe('backup-action / retention-action registration', () => {
    it('registers backup-action in NODE_REGISTRY', () => {
      expect(NODE_REGISTRY.some((n) => n.type === 'backup-action')).toBe(true);
    });

    it('registers retention-action in NODE_REGISTRY', () => {
      expect(NODE_REGISTRY.some((n) => n.type === 'retention-action')).toBe(true);
    });

    it('backup-action is reachable via getNodeDefinition', () => {
      expect(getNodeDefinition('backup-action')?.type).toBe('backup-action');
    });

    it('retention-action is reachable via getNodeDefinition', () => {
      expect(getNodeDefinition('retention-action')?.type).toBe('retention-action');
    });
  });

  describe('decision (a): legacy pack-action drops the 7z option', () => {
    it('pack-action format select no longer offers 7z', () => {
      const def = getNodeDefinition('pack-action');
      const formatField = def?.configFields.find((f) => f.key === 'format');
      const values = formatField?.options?.map((o) => o.value) ?? [];
      expect(values).not.toContain('7z');
    });

    it('pack-action still offers zip, tar.gz and tar.bz2', () => {
      const def = getNodeDefinition('pack-action');
      const formatField = def?.configFields.find((f) => f.key === 'format');
      const values = formatField?.options?.map((o) => o.value) ?? [];
      expect(values).toEqual(['zip', 'tar.gz', 'tar.bz2']);
    });

    it('backup-action KEEPS the 7z option — createBackup() actually supports it', () => {
      const def = getNodeDefinition('backup-action');
      const formatField = def?.configFields.find((f) => f.key === 'format');
      const values = formatField?.options?.map((o) => o.value) ?? [];
      expect(values).toContain('7z');
    });
  });

  describe('decision (b): retention destDir reads as deliberate, not unset', () => {
    it('retention-action destDir is NOT required — the empty state is a valid, meaningful choice', () => {
      const def = getNodeDefinition('retention-action');
      const destDirField = def?.configFields.find((f) => f.key === 'destDir');
      expect(destDirField?.required).not.toBe(true);
    });

    it('retention-action destDir carries a hintKey explaining both states', () => {
      const def = getNodeDefinition('retention-action');
      const destDirField = def?.configFields.find((f) => f.key === 'destDir');
      expect(typeof destDirField?.hintKey).toBe('string');
      expect(destDirField?.hintKey).not.toBe('');
    });

    it('backup-action destDir stays required — a backup step without a destination is a config error', () => {
      const def = getNodeDefinition('backup-action');
      const destDirField = def?.configFields.find((f) => f.key === 'destDir');
      expect(destDirField?.required).toBe(true);
    });
  });
});
