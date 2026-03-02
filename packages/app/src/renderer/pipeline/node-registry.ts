// ---------------------------------------------------------------------------
// SyncVault — Pipeline Node Registry
// ---------------------------------------------------------------------------
// Defines all available node types, their config fields, and connection rules.
// ---------------------------------------------------------------------------

import type { NodeDefinition } from './types.js';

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
    defaultValue: 3,
    dependsOn: { key: 'retry', value: true },
    section: 'advanced',
  },
  {
    key: 'retryDelayMs',
    labelKey: 'pipeline.config.retryDelayMs',
    type: 'number',
    defaultValue: 5000,
    dependsOn: { key: 'retry', value: true },
    section: 'advanced',
  },
];

/** Conflict resolution field for file-writing nodes (shown in Advanced section). */
const CONFLICT_FIELDS: NodeDefinition['configFields'] = [
  {
    key: 'conflictResolution',
    labelKey: 'pipeline.config.conflictResolution',
    type: 'select',
    defaultValue: 'overwrite',
    section: 'advanced',
    options: [
      { value: 'overwrite', labelKey: 'pipeline.config.conflictOverwrite' },
      { value: 'overwrite-if-newer', labelKey: 'pipeline.config.conflictOverwriteIfNewer' },
      { value: 'copy-with-timestamp', labelKey: 'pipeline.config.conflictCopyWithTimestamp' },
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
    { key: 'minSize', labelKey: 'pipeline.config.minSize', type: 'number' },
    { key: 'maxSize', labelKey: 'pipeline.config.maxSize', type: 'number' },
    {
      key: 'includeHidden',
      labelKey: 'pipeline.config.includeHidden',
      type: 'checkbox',
      defaultValue: false,
    },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

const encryptAction: NodeDefinition = {
  type: 'encrypt',
  category: 'action',
  labelKey: 'pipeline.nodes.encrypt',
  descriptionKey: 'pipeline.nodes.encryptDesc',
  icon: 'shield',
  group: 'transforms',
  configFields: [
    {
      key: 'keyMode',
      labelKey: 'pipeline.config.encryptKeyMode',
      type: 'select',
      defaultValue: 'generate-save',
      options: [
        { value: 'generate-save', labelKey: 'pipeline.config.encryptKeyGenerateSave' },
        { value: 'generate-export', labelKey: 'pipeline.config.encryptKeyGenerateExport' },
        { value: 'import', labelKey: 'pipeline.config.encryptKeyImport' },
      ],
    },
    {
      key: 'keyPath',
      labelKey: 'pipeline.config.encryptKeyPath',
      type: 'path',
      required: true,
      dependsOn: { key: 'keyMode', value: 'import' },
    },
    {
      key: 'keyExportPath',
      labelKey: 'pipeline.config.encryptKeyExportPath',
      type: 'path',
      required: true,
      dependsOn: { key: 'keyMode', value: 'generate-export' },
    },
    {
      key: 'algorithm',
      labelKey: 'pipeline.config.encryptAlgorithm',
      type: 'select',
      defaultValue: 'aes-256-gcm',
      section: 'advanced',
      options: [
        { value: 'aes-256-gcm', labelKey: 'pipeline.config.encryptAlgAes256Gcm' },
        { value: 'aes-256-cbc', labelKey: 'pipeline.config.encryptAlgAes256Cbc' },
      ],
    },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

const copyAction: NodeDefinition = {
  type: 'copy-action',
  category: 'action',
  labelKey: 'pipeline.nodes.copyAction',
  descriptionKey: 'pipeline.nodes.copyActionDesc',
  icon: 'copy',
  group: 'fileOps',
  configFields: [
    ...CONFLICT_FIELDS,
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

const moveAction: NodeDefinition = {
  type: 'move-action',
  category: 'action',
  labelKey: 'pipeline.nodes.moveAction',
  descriptionKey: 'pipeline.nodes.moveActionDesc',
  icon: 'move',
  group: 'fileOps',
  configFields: [
    ...CONFLICT_FIELDS,
    ...RETRY_FIELDS,
  ],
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
  configFields: [
    { key: 'olderThanDays', labelKey: 'pipeline.config.olderThanDays', type: 'number' },
    { key: 'largerThanKb', labelKey: 'pipeline.config.largerThanKb', type: 'number' },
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
      key: 'format',
      labelKey: 'pipeline.config.packFormat',
      type: 'select',
      defaultValue: 'zip',
      options: [
        { value: 'zip', labelKey: 'pipeline.config.packFormatZip' },
        { value: '7z', labelKey: 'pipeline.config.packFormat7z' },
        { value: 'tar.gz', labelKey: 'pipeline.config.packFormatTarGz' },
        { value: 'tar.bz2', labelKey: 'pipeline.config.packFormatTarBz2' },
      ],
    },
    { key: 'outputName', labelKey: 'pipeline.config.outputName', type: 'text', required: true },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

const compareAction: NodeDefinition = {
  type: 'compare-action',
  category: 'action',
  labelKey: 'pipeline.nodes.compareAction',
  descriptionKey: 'pipeline.nodes.compareActionDesc',
  icon: 'compare',
  group: 'transforms',
  configFields: [
    {
      key: 'mode',
      labelKey: 'pipeline.config.compareMode',
      type: 'select',
      defaultValue: 'checksum',
      options: [
        { value: 'checksum', labelKey: 'pipeline.config.compareModeChecksum' },
        { value: 'size-mtime', labelKey: 'pipeline.config.compareModeSizeMtime' },
      ],
    },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['action'],
  validSuccessors: ['action'],
};

const versionBackupAction: NodeDefinition = {
  type: 'version-backup',
  category: 'action',
  labelKey: 'pipeline.nodes.versionBackup',
  descriptionKey: 'pipeline.nodes.versionBackupDesc',
  icon: 'layers',
  group: 'transforms',
  configFields: [...RETRY_FIELDS],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

const waitAction: NodeDefinition = {
  type: 'wait-action',
  category: 'action',
  labelKey: 'pipeline.nodes.waitAction',
  descriptionKey: 'pipeline.nodes.waitActionDesc',
  icon: 'clock',
  group: 'flow',
  configFields: [
    {
      key: 'waitMode',
      labelKey: 'pipeline.config.waitMode',
      type: 'select',
      defaultValue: 'time',
      options: [
        { value: 'time', labelKey: 'pipeline.config.waitModeTime' },
        { value: 'triggers', labelKey: 'pipeline.config.waitModeTriggers' },
      ],
    },
    {
      key: 'waitMinutes',
      labelKey: 'pipeline.config.waitMinutes',
      type: 'number',
      defaultValue: 5,
      dependsOn: { key: 'waitMode', value: 'time' },
    },
    {
      key: 'waitTriggerCount',
      labelKey: 'pipeline.config.waitTriggerCount',
      type: 'number',
      defaultValue: 1,
      dependsOn: { key: 'waitMode', value: 'triggers' },
    },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

const emailAction: NodeDefinition = {
  type: 'email-action',
  category: 'action',
  labelKey: 'pipeline.nodes.emailAction',
  descriptionKey: 'pipeline.nodes.emailActionDesc',
  icon: 'email',
  group: 'notifications',
  configFields: [
    {
      key: 'emailMode',
      labelKey: 'pipeline.config.emailMode',
      type: 'select',
      defaultValue: 'notification',
      options: [
        { value: 'notification', labelKey: 'pipeline.config.emailModeNotification' },
        { value: 'attachment', labelKey: 'pipeline.config.emailModeAttachment' },
      ],
    },
    {
      key: 'subject',
      labelKey: 'pipeline.config.emailSubject',
      type: 'text',
      required: true,
      placeholder: 'SyncVault — {filename}',
    },
    {
      key: 'body',
      labelKey: 'pipeline.config.emailBody',
      type: 'text',
      placeholder: 'Backed up {filename} on {date} at {time}',
    },
    ...RETRY_FIELDS,
  ],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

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

/** All registered pipeline node definitions. */
export const NODE_REGISTRY: readonly NodeDefinition[] = [
  // Sources
  localSource,
  ftpSource,
  sftpSource,
  // Actions
  filterAction,
  encryptAction,
  versionBackupAction,
  copyAction,
  moveAction,
  deleteAction,
  deleteConditionAction,
  packAction,
  compareAction,
  waitAction,
  emailAction,
  // Destinations
  localDest,
  ftpDest,
  sftpDest,
] as const;

/** Look up a node definition by type string. */
export function getNodeDefinition(type: string): NodeDefinition | undefined {
  return NODE_REGISTRY.find((n) => n.type === type);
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
