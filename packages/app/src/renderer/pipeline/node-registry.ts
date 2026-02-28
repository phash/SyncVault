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

const filterAction: NodeDefinition = {
  type: 'filter',
  category: 'action',
  labelKey: 'pipeline.nodes.filter',
  descriptionKey: 'pipeline.nodes.filterDesc',
  icon: 'filter',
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
  configFields: [],
  validPredecessors: ['source', 'action'],
  validSuccessors: ['action', 'destination'],
};

const versionBackupAction: NodeDefinition = {
  type: 'version-backup',
  category: 'action',
  labelKey: 'pipeline.nodes.versionBackup',
  descriptionKey: 'pipeline.nodes.versionBackupDesc',
  icon: 'layers',
  configFields: [],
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
  configFields: [{ key: 'path', labelKey: 'pipeline.config.path', type: 'path', required: true }],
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
