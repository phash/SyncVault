// ---------------------------------------------------------------------------
// SyncVault — Workflow Templates
// ---------------------------------------------------------------------------
// Pre-configured pipeline graphs for the WorkflowWizard.
// Each template defines a set of steps and edges that can be
// instantiated as a new workflow with minimal configuration.
// ---------------------------------------------------------------------------

import type { NodeCategory } from './types.js';

export interface TemplateStep {
  type: string;
  category: NodeCategory;
  defaultConfig: Record<string, unknown>;
}

export interface TemplateEdge {
  fromIndex: number;
  toIndex: number;
}

export interface WorkflowTemplate {
  id: string;
  nameKey: string;
  descriptionKey: string;
  icon: string;
  steps: TemplateStep[];
  edges: TemplateEdge[];
}

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  {
    id: 'simple-backup',
    nameKey: 'wizard.templateBackup',
    descriptionKey: 'wizard.templateBackupDesc',
    icon: '\uD83D\uDCE6',
    steps: [
      { type: 'source-local', category: 'source', defaultConfig: {} },
      { type: 'copy-action', category: 'action', defaultConfig: {} },
      { type: 'dest-local', category: 'destination', defaultConfig: {} },
    ],
    edges: [
      { fromIndex: 0, toIndex: 1 },
      { fromIndex: 1, toIndex: 2 },
    ],
  },
  // B4 (audit v0.4.2): `two-way-sync` and `encrypted-backup` templates
  // removed — they referenced step types (`compare-action`, `encrypt-action`)
  // whose executor branches did nothing. Re-add when real implementations
  // ship.
  {
    id: 'photo-archive',
    nameKey: 'wizard.templatePhoto',
    descriptionKey: 'wizard.templatePhotoDesc',
    icon: '\uD83D\uDCF7',
    steps: [
      { type: 'source-local', category: 'source', defaultConfig: {} },
      {
        type: 'filter-action',
        category: 'action',
        defaultConfig: { pattern: '*.{jpg,jpeg,png,heic,raw}' },
      },
      { type: 'copy-action', category: 'action', defaultConfig: {} },
      { type: 'dest-local', category: 'destination', defaultConfig: {} },
    ],
    edges: [
      { fromIndex: 0, toIndex: 1 },
      { fromIndex: 1, toIndex: 2 },
      { fromIndex: 2, toIndex: 3 },
    ],
  },
  {
    id: 'blank',
    nameKey: 'wizard.templateBlank',
    descriptionKey: 'wizard.templateBlankDesc',
    icon: '\u2795',
    steps: [],
    edges: [],
  },
];
