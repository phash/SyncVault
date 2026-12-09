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

    // Fix round 1 (important): removing '7z' from the offered options left a
    // stored `format: '7z'` legacy pack step rendering as a BLANK select —
    // not required, no hintKey, isConfigured stays true, so nothing draws
    // the eye to it. A user could "fix" the blank box by picking zip,
    // silently changing their backup's compression format on a node they
    // never meant to touch.
    it('pack-action format field records 7z as a legacyOptions entry, so the select can render it', () => {
      const def = getNodeDefinition('pack-action');
      const formatField = def?.configFields.find((f) => f.key === 'format');
      const legacy = formatField?.legacyOptions?.find((o) => o.value === '7z');
      expect(legacy).toBeDefined();
      expect(typeof legacy?.labelKey).toBe('string');
    });

    it('pack-action format field carries a hintKey explaining the 7z removal', () => {
      const def = getNodeDefinition('pack-action');
      const formatField = def?.configFields.find((f) => f.key === 'format');
      expect(typeof formatField?.hintKey).toBe('string');
      expect(formatField?.hintKey).not.toBe('');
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

// Review 2026-11-12 #69: the editor showed "Überschreiben" as the default of
// "Wenn Zieldatei bereits vorhanden" while the engine did something else, and
// offered "copy with timestamp", which neither save path can carry out.
describe('node-registry — conflict setting (review 2026-11-12 #69)', () => {
  it.each([
    ['copy-action', ['overwrite', 'overwrite-if-newer', 'skip']],
    // A move cannot "skip": a kept destination file that differs from the
    // source fails the move's content check (the source is kept), always.
    ['move-action', ['overwrite', 'overwrite-if-newer']],
    ['local-dest', ['overwrite', 'overwrite-if-newer', 'skip']],
  ])('%s shows the engine default and offers only what the engine does', (type, values) => {
    const field = getNodeDefinition(type)?.configFields.find((f) => f.key === 'conflictResolution');
    expect(field?.defaultValue).toBe('overwrite-if-newer');
    expect(field?.options?.map((o) => o.value).sort()).toEqual(values);
  });
});

// Review 2026-11-12 #34: the editor offered nodes and fields the strict step
// schemas refuse, so the whole workflow could not be saved.
describe('node-registry — only what can be saved (#34)', () => {
  // Field feedback 2026-12: the FTP / SFTP nodes and their connection forms
  // are gone. A job stored with one comes as `{ type: 'unsupported' }` and is
  // shown by the one "no longer supported" node per side, with no fields.
  it('offers no FTP / SFTP or unsupported node, but resolves the unsupported ones', () => {
    expect(NODE_REGISTRY.some((n) => /^s?ftp-|^unsupported-/.test(n.type))).toBe(false);
    expect(getNodeDefinition('ftp-source')).toBeUndefined();
    expect(getNodeDefinition('sftp-dest')).toBeUndefined();
    expect(getNodeDefinition('unsupported-source')?.configFields).toEqual([]);
    expect(getNodeDefinition('unsupported-dest')?.category).toBe('destination');
  });

  it('the wait node asks only for minutes, always visible', () => {
    const fields = getNodeDefinition('wait-action')?.configFields ?? [];
    expect(fields.map((f) => f.key)).not.toContain('waitMode');
    expect(fields.map((f) => f.key)).not.toContain('waitTriggerCount');
    const minutes = fields.find((f) => f.key === 'waitMinutes');
    expect(minutes?.dependsOn).toBeUndefined();
    expect(minutes?.defaultValue).toBe(5);
  });
});
