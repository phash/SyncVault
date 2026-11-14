// ---------------------------------------------------------------------------
// SyncVault — Pipeline Node Registry
// ---------------------------------------------------------------------------
// Defines all available node types, their config fields, and connection rules.
// ---------------------------------------------------------------------------

import type { ActionType, NodeDefinition } from './types.js';

// ── Source Nodes ────────────────────────────────────────────────────────────

const localSource: NodeDefinition = {
  type: 'local-source',
  category: 'source',
  labelKey: 'pipeline.nodes.localSource',
  descriptionKey: 'pipeline.nodes.localSourceDesc',
  icon: 'folder',
  configFields: [{ key: 'path', labelKey: 'pipeline.config.path', type: 'path', required: true }],
  validPredecessors: [],
  validSuccessors: ['action', 'destination'],
};

const ftpSource: NodeDefinition = {
  type: 'ftp-source',
  category: 'source',
  labelKey: 'pipeline.nodes.ftpSource',
  descriptionKey: 'pipeline.nodes.ftpSourceDesc',
  icon: 'server',
  configFields: [
    { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
    { key: 'port', labelKey: 'pipeline.config.port', type: 'number', defaultValue: 21 },
    { key: 'username', labelKey: 'pipeline.config.username', type: 'text', required: true },
    { key: 'password', labelKey: 'pipeline.config.password', type: 'password', required: true },
    {
      key: 'path',
      labelKey: 'pipeline.config.path',
      type: 'text',
      required: true,
      placeholder: '/',
    },
    { key: 'secure', labelKey: 'pipeline.config.secure', type: 'checkbox', defaultValue: false },
  ],
  validPredecessors: [],
  validSuccessors: ['action', 'destination'],
};

const sftpSource: NodeDefinition = {
  type: 'sftp-source',
  category: 'source',
  labelKey: 'pipeline.nodes.sftpSource',
  descriptionKey: 'pipeline.nodes.sftpSourceDesc',
  icon: 'lock',
  configFields: [
    { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
    { key: 'port', labelKey: 'pipeline.config.port', type: 'number', defaultValue: 22 },
    { key: 'username', labelKey: 'pipeline.config.username', type: 'text', required: true },
    { key: 'password', labelKey: 'pipeline.config.password', type: 'password' },
    { key: 'privateKey', labelKey: 'pipeline.config.privateKey', type: 'text' },
    {
      key: 'path',
      labelKey: 'pipeline.config.path',
      type: 'text',
      required: true,
      placeholder: '/',
    },
  ],
  validPredecessors: [],
  validSuccessors: ['action', 'destination'],
};

// ── Action Nodes ───────────────────────────────────────────────────────────

/**
 * What the retry fields show before the user types a number, and what a
 * ticked "retry" compiles to when the number fields were left alone or
 * cleared. One constant for both, so they cannot drift (review 2026-11-12 #36).
 */
export const RETRY_DEFAULTS = { count: 3, delayMs: 5000 } as const;

/** Shared retry config fields added to all action nodes (shown in Advanced section). */
const RETRY_FIELDS: NodeDefinition['configFields'] = [
  {
    key: 'retry',
    labelKey: 'pipeline.config.retry',
    type: 'checkbox',
    defaultValue: false,
    section: 'advanced',
  },
  {
    key: 'retryCount',
    labelKey: 'pipeline.config.retryCount',
    type: 'number',
    defaultValue: RETRY_DEFAULTS.count,
    dependsOn: { key: 'retry', value: true },
    section: 'advanced',
  },
  {
    key: 'retryDelayMs',
    labelKey: 'pipeline.config.retryDelayMs',
    type: 'number',
    defaultValue: RETRY_DEFAULTS.delayMs,
    dependsOn: { key: 'retry', value: true },
    section: 'advanced',
  },
];

/**
 * Conflict resolution field for file-writing nodes (shown in Advanced section).
 *
 * Review 2026-11-12 #69: the default shown is what the engine does when the
 * field is never touched (`overwrite-if-newer` for a workflow step,
 * NewerWins for a job), and only values the engine carries out are offered —
 * "copy with timestamp" had no implementation on either save path.
 */
const CONFLICT_FIELDS: NodeDefinition['configFields'] = [
  {
    key: 'conflictResolution',
    labelKey: 'pipeline.config.conflictResolution',
    type: 'select',
    defaultValue: 'overwrite-if-newer',
    section: 'advanced',
    options: [
      { value: 'overwrite', labelKey: 'pipeline.config.conflictOverwrite' },
      { value: 'overwrite-if-newer', labelKey: 'pipeline.config.conflictOverwriteIfNewer' },
      { value: 'skip', labelKey: 'pipeline.config.conflictSkip' },
    ],
  },
];

const filterAction: NodeDefinition = {
  type: 'filter',
  category: 'action',
  labelKey: 'pipeline.nodes.filter',
  descriptionKey: 'pipeline.nodes.filterDesc',
  icon: 'filter',
  group: 'transforms',
  configFields: [
    {
      key: 'include',
      labelKey: 'pipeline.config.includePatterns',
      type: 'text',
      placeholder: '*.docx, *.pdf',
    },
    {
      key: 'exclude',
      labelKey: 'pipeline.config.excludePatterns',
      type: 'text',
      placeholder: 'node_modules, .git',
    },
    // Bounds: the step schemas in core `workflow-schemas.ts` (review 3 #80).
    { key: 'minSize', labelKey: 'pipeline.config.minSize', type: 'number', min: 0, integer: true },
    { key: 'maxSize', labelKey: 'pipeline.config.maxSize', type: 'number', min: 0, integer: true },
    {
      key: 'includeHidden',
      labelKey: 'pipeline.config.includeHidden',
      type: 'checkbox',
      // Review 2026-11-12 (3) #10 / owner decision #50: dot-files are
      // included by default. A filter node in a loaded mirror or two-way job
      // starts unticked instead (`initialNodeConfig`).
      defaultValue: true,
    },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

// B4 (audit v0.4.2): `encryptAction` removed. The executor stub silently
// copied files unencrypted, which was an active safety lie. Re-introduce
// alongside a real AES-GCM implementation that ships encrypted bytes to
// the destination + a round-trip integration test.

const copyAction: NodeDefinition = {
  type: 'copy-action',
  category: 'action',
  labelKey: 'pipeline.nodes.copyAction',
  descriptionKey: 'pipeline.nodes.copyActionDesc',
  icon: 'copy',
  group: 'fileOps',
  configFields: [...CONFLICT_FIELDS, ...RETRY_FIELDS],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

/**
 * A move offers no "skip": a kept destination file that differs from the
 * source fails the move's content check (the source is kept, the step
 * fails) — the option could never succeed.
 */
const MOVE_CONFLICT_FIELDS: NodeDefinition['configFields'] = CONFLICT_FIELDS.map((field) => ({
  ...field,
  ...(field.options === undefined
    ? {}
    : { options: field.options.filter((o) => o.value !== 'skip') }),
}));

const moveAction: NodeDefinition = {
  type: 'move-action',
  category: 'action',
  labelKey: 'pipeline.nodes.moveAction',
  descriptionKey: 'pipeline.nodes.moveActionDesc',
  icon: 'move',
  group: 'fileOps',
  configFields: [...MOVE_CONFLICT_FIELDS, ...RETRY_FIELDS],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

const deleteAction: NodeDefinition = {
  type: 'delete-action',
  category: 'action',
  labelKey: 'pipeline.nodes.deleteAction',
  descriptionKey: 'pipeline.nodes.deleteActionDesc',
  icon: 'trash',
  group: 'fileOps',
  configFields: [...RETRY_FIELDS],
  validPredecessors: ['source', 'action'],
  validSuccessors: [],
};

const deleteConditionAction: NodeDefinition = {
  type: 'delete-condition-action',
  category: 'action',
  labelKey: 'pipeline.nodes.deleteConditionAction',
  descriptionKey: 'pipeline.nodes.deleteConditionActionDesc',
  icon: 'trash',
  group: 'fileOps',
  advanced: true,
  configFields: [
    {
      key: 'olderThanDays',
      labelKey: 'pipeline.config.olderThanDays',
      type: 'number',
      min: 0,
      integer: true,
    },
    {
      key: 'largerThanKb',
      labelKey: 'pipeline.config.largerThanKb',
      type: 'number',
      min: 0,
      integer: true,
    },
    { key: 'nameRegex', labelKey: 'pipeline.config.nameRegex', type: 'text' },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: [],
};

const packAction: NodeDefinition = {
  type: 'pack-action',
  category: 'action',
  labelKey: 'pipeline.nodes.packAction',
  descriptionKey: 'pipeline.nodes.packActionDesc',
  icon: 'archive',
  group: 'transforms',
  configFields: [
    {
      // Task 7 (decision a): '7z' removed from the offered options. Task 4
      // made `packFiles()` throw `PACK_FORMAT_UNSUPPORTED` for a '7z'
      // request — it used to silently write a ZIP under a .7z name. The
      // schema (`PackConfigSchema.format`) still accepts '7z' so a stored
      // legacy workflow with that value keeps loading and fails loudly at
      // run time, exactly as intended; only the UI offer is gone. Contrast
      // `backupAction` below, whose 'backup' step type runs through
      // `createBackup()` — a real 7-Zip binary path — so it keeps '7z'.
      //
      // Fix round 1: a stored `format: '7z'` no longer matches any option,
      // which would otherwise render the select BLANK — not required, no
      // badge, isConfigured stays true, nothing draws the eye to it. A user
      // could "fix" the blank box by picking zip, silently changing their
      // backup's compression format. `legacyOptions` renders the actual
      // stored value as a disabled option instead of a blank box, and
      // `hintKey` explains why it is there and what to do next.
      key: 'format',
      labelKey: 'pipeline.config.packFormat',
      type: 'select',
      defaultValue: 'zip',
      options: [
        { value: 'zip', labelKey: 'pipeline.config.packFormatZip' },
        { value: 'tar.gz', labelKey: 'pipeline.config.packFormatTarGz' },
        { value: 'tar.bz2', labelKey: 'pipeline.config.packFormatTarBz2' },
      ],
      legacyOptions: [{ value: '7z', labelKey: 'pipeline.config.packFormat7z' }],
      hintKey: 'pipeline.config.packFormatLegacyHint',
    },
    { key: 'outputName', labelKey: 'pipeline.config.outputName', type: 'text', required: true },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

// B4 (audit v0.4.2): `compareAction` and `versionBackupAction` removed —
// both executor branches were pass-through warnings that changed nothing.

// ── Sicherung (backup + retention, Task 7) ──────────────────────────────
// Editor-side counterpart to the core `backup` / `retention` step types
// (Task 6). `backup` writes exactly one dated artifact per run via
// `createBackup()`; `retention` deletes the surplus ones through the
// artifact ledger.

const backupAction: NodeDefinition = {
  type: 'backup-action',
  category: 'action',
  labelKey: 'pipeline.nodes.backupAction',
  descriptionKey: 'pipeline.nodes.backupActionDesc',
  icon: 'shield',
  group: 'transforms',
  configFields: [
    { key: 'destDir', labelKey: 'pipeline.config.destDir', type: 'path', required: true },
    {
      key: 'nameTemplate',
      labelKey: 'pipeline.config.nameTemplate',
      type: 'text',
      required: true,
      placeholder: 'sicherung_%YYYY%MM%DD',
    },
    { key: 'packed', labelKey: 'pipeline.config.packed', type: 'checkbox', defaultValue: true },
    {
      key: 'format',
      labelKey: 'pipeline.config.packFormat',
      type: 'select',
      defaultValue: '7z',
      options: [
        { value: '7z', labelKey: 'pipeline.config.packFormat7z' },
        { value: 'zip', labelKey: 'pipeline.config.packFormatZip' },
        { value: 'tar.gz', labelKey: 'pipeline.config.packFormatTarGz' },
      ],
    },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action'],
};

const retentionAction: NodeDefinition = {
  type: 'retention-action',
  category: 'action',
  labelKey: 'pipeline.nodes.retentionAction',
  descriptionKey: 'pipeline.nodes.retentionActionDesc',
  icon: 'trash',
  group: 'transforms',
  configFields: [
    // Task 7 (decision b): NOT required, and carries a hintKey. Task 6 made
    // this field's empty state meaningful — SET scopes the prune to
    // artifacts recorded for that one folder, EMPTY prunes across every
    // destination recorded for this workflow. A bare required path field
    // would both block the (valid, common) "prune everywhere" choice in the
    // editor AND let a clear-to-empty read as an oversight instead of the
    // deliberate blast-radius change it is. The label + hint (see
    // pipeline.config.retentionDestDir / retentionDestDirHint) spell out
    // both states explicitly.
    {
      key: 'destDir',
      labelKey: 'pipeline.config.retentionDestDir',
      type: 'path',
      hintKey: 'pipeline.config.retentionDestDirHint',
    },
    {
      key: 'keepCount',
      labelKey: 'pipeline.config.keepCount',
      type: 'number',
      defaultValue: 0,
      min: 0,
      max: 999,
      integer: true,
    },
  ],
  validPredecessors: ['action'],
  validSuccessors: [],
};

const waitAction: NodeDefinition = {
  type: 'wait-action',
  category: 'action',
  labelKey: 'pipeline.nodes.waitAction',
  descriptionKey: 'pipeline.nodes.waitActionDesc',
  icon: 'clock',
  group: 'flow',
  advanced: true,
  // Review 2026-11-12 #34: the engine only waits a number of minutes. The
  // "wait for triggers" mode it offered next to that never existed, and its
  // keys made the step unsavable.
  configFields: [
    {
      key: 'waitMinutes',
      labelKey: 'pipeline.config.waitMinutes',
      type: 'number',
      defaultValue: 5,
      min: 0,
      max: 1440,
      integer: true,
    },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

// B4 (audit v0.4.2): `emailAction` removed — the executor branch only
// logged "pass-through" and did not actually trigger the EmailService.
// The real email-on-job-completion flow lives on the JobOptions side.

// ── Destination Nodes ──────────────────────────────────────────────────────

const localDest: NodeDefinition = {
  type: 'local-dest',
  category: 'destination',
  labelKey: 'pipeline.nodes.localDest',
  descriptionKey: 'pipeline.nodes.localDestDesc',
  icon: 'folder',
  configFields: [
    { key: 'path', labelKey: 'pipeline.config.path', type: 'path', required: true },
    ...CONFLICT_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: [],
};

const ftpDest: NodeDefinition = {
  type: 'ftp-dest',
  category: 'destination',
  labelKey: 'pipeline.nodes.ftpDest',
  descriptionKey: 'pipeline.nodes.ftpDestDesc',
  icon: 'server',
  configFields: [
    { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
    { key: 'port', labelKey: 'pipeline.config.port', type: 'number', defaultValue: 21 },
    { key: 'username', labelKey: 'pipeline.config.username', type: 'text', required: true },
    { key: 'password', labelKey: 'pipeline.config.password', type: 'password', required: true },
    {
      key: 'path',
      labelKey: 'pipeline.config.path',
      type: 'text',
      required: true,
      placeholder: '/',
    },
    { key: 'secure', labelKey: 'pipeline.config.secure', type: 'checkbox', defaultValue: false },
    ...CONFLICT_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: [],
};

const sftpDest: NodeDefinition = {
  type: 'sftp-dest',
  category: 'destination',
  labelKey: 'pipeline.nodes.sftpDest',
  descriptionKey: 'pipeline.nodes.sftpDestDesc',
  icon: 'lock',
  configFields: [
    { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
    { key: 'port', labelKey: 'pipeline.config.port', type: 'number', defaultValue: 22 },
    { key: 'username', labelKey: 'pipeline.config.username', type: 'text', required: true },
    { key: 'password', labelKey: 'pipeline.config.password', type: 'password' },
    { key: 'privateKey', labelKey: 'pipeline.config.privateKey', type: 'text' },
    {
      key: 'path',
      labelKey: 'pipeline.config.path',
      type: 'text',
      required: true,
      placeholder: '/',
    },
    ...CONFLICT_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: [],
};

// ── Registry ───────────────────────────────────────────────────────────────

/**
 * Every ACTION node, keyed by its own node type.
 *
 * `satisfies Record<ActionType, NodeDefinition>` is the point of the shape:
 * `ActionType` (pipeline/types.ts) was imported by nothing, so it could drift
 * away from this registry — and away from `compiler.ts`'s routing sets, which
 * decide whether a graph is saved through the Job API or the Workflow API —
 * without anything failing. Now adding an action here without adding it to
 * `ActionType`, or removing one from `ActionType` that still exists here, is a
 * type error. Insertion order is the sidebar order and is preserved by
 * `Object.values`.
 */
const ACTION_NODES = {
  filter: filterAction,
  'copy-action': copyAction,
  'move-action': moveAction,
  'delete-action': deleteAction,
  'delete-condition-action': deleteConditionAction,
  'pack-action': packAction,
  'backup-action': backupAction,
  'retention-action': retentionAction,
  'wait-action': waitAction,
} satisfies Record<ActionType, NodeDefinition>;

/**
 * Every node the editor OFFERS (sidebar, suggestions).
 *
 * Review 2026-11-12 #34: the FTP / SFTP nodes are not offered. No sync path
 * carries them (the job route answers `adapter-not-wired`, the workflow
 * schema has no host fields), so a graph with one could never be saved.
 * Their definitions stay resolvable through `getNodeDefinition`, so a stored
 * graph that still has one is shown as it is.
 */
export const NODE_REGISTRY: readonly NodeDefinition[] = [
  // Sources
  localSource,
  // Actions
  ...Object.values(ACTION_NODES),
  // Destinations
  localDest,
];

/** Definitions no longer offered, but still shown for stored graphs. */
const LEGACY_NODES: readonly NodeDefinition[] = [ftpSource, sftpSource, ftpDest, sftpDest];

/**
 * Node types of the removed FTP / SFTP adapters. A graph holding one is
 * refused before save (`validatePipeline`): compiled into a workflow it would
 * lose its connection and silently become a local folder.
 */
export const LEGACY_NODE_TYPES: ReadonlySet<string> = new Set(LEGACY_NODES.map((n) => n.type));

/**
 * Static relevance scores: for each node type, maps successor types to a
 * relevance score (0–1). Higher = more likely the user wants this next.
 * Used by the SuggestionPopup to rank "Empfohlen" vs "Weitere".
 */
export const RELEVANCE_MAP: Record<string, Record<string, number>> = {
  'local-source': {
    filter: 1.0,
    'copy-action': 0.8,
    'move-action': 0.6,
    'local-dest': 0.4,
  },
  filter: {
    'copy-action': 1.0,
    'move-action': 0.8,
    'pack-action': 0.6,
    'local-dest': 0.5,
  },
  'copy-action': { 'local-dest': 1.0 },
  'move-action': { 'local-dest': 1.0 },
  // Review 2026-11-12 #11: Packen writes into the destination right after
  // it — Packen → Kopieren left no archive, so it is no longer suggested.
  'pack-action': { 'local-dest': 1.0 },
  'wait-action': { 'copy-action': 0.8, 'move-action': 0.7 },
  'delete-action': {}, // terminal — no successors
  'delete-condition-action': {}, // terminal — no successors
};

/** Get the static relevance score for a from→to node type pair. */
export function getRelevanceScore(fromType: string, toType: string): number {
  return RELEVANCE_MAP[fromType]?.[toType] ?? 0.1;
}

/**
 * Maps action types to their valid file-watcher events.
 * Used to filter trigger options based on pipeline context.
 */
export const VALID_TRIGGER_EVENTS: Record<string, string[]> = {
  'copy-action': ['on-create', 'on-change'],
  'move-action': ['on-create'],
  'delete-action': ['on-delete'],
  'delete-condition-action': ['on-delete'],
  'pack-action': ['on-create', 'on-change'],
  filter: ['on-create', 'on-change', 'on-delete'],
  'wait-action': ['on-create', 'on-change', 'on-delete'],
};

/** Get valid file-watcher events for a set of action types in a pipeline. */
export function getValidTriggerEvents(actionTypes: string[]): string[] {
  if (actionTypes.length === 0) return ['on-create', 'on-change', 'on-delete'];
  const union = new Set<string>();
  for (const type of actionTypes) {
    const events = VALID_TRIGGER_EVENTS[type];
    if (events) events.forEach((e) => union.add(e));
  }
  return union.size > 0 ? Array.from(union) : ['on-create', 'on-change', 'on-delete'];
}

/** Look up a node definition by type string. */
export function getNodeDefinition(type: string): NodeDefinition | undefined {
  return NODE_REGISTRY.find((n) => n.type === type) ?? LEGACY_NODES.find((n) => n.type === type);
}

/** Get all node definitions for a given category. */
export function getNodesByCategory(
  category: 'source' | 'action' | 'destination',
): NodeDefinition[] {
  return NODE_REGISTRY.filter((n) => n.category === category);
}

/**
 * Given a node category, return valid successor node definitions.
 * Used by the suggestion popup to show only valid next steps.
 */
export function getValidSuccessors(
  fromCategory: 'source' | 'action' | 'destination',
): NodeDefinition[] {
  return NODE_REGISTRY.filter((n) => n.validPredecessors.includes(fromCategory));
}
