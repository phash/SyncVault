// ---------------------------------------------------------------------------
// SyncVault — Pipeline Editor Data Types
// ---------------------------------------------------------------------------
// UI-only types for the visual node-based pipeline editor.
// The pipeline is compiled to/from the existing Job model for API calls.
// ---------------------------------------------------------------------------

import type { JobOptions, JobType } from '@syncvault/core';

/** Category of a pipeline node. */
export type NodeCategory = 'source' | 'action' | 'destination';

/** Available source types (maps to Location.type). */
export type SourceType = 'local' | 'ftp' | 'sftp';

/** Available action types (intermediate pipeline steps).
 *
 * B4 (audit v0.4.2) removed `encrypt`, `version-backup`, `compare-action`,
 * `email-action` — their executor stubs did nothing but the UI presented
 * them as working. See workflow-types.ts for the core-level rationale.
 *
 * Load-bearing, not documentation: `node-registry.ts` pins its action table
 * to this union with `satisfies Record<ActionType, NodeDefinition>`, and
 * `compiler.ts` types its Job-API routing sets with it. Add an action node
 * without adding it here (or the reverse) and the build fails — which is what
 * the two node types added for the Sicherung, and `wait-action` before them,
 * silently did not do. */
export type ActionType =
  | 'filter'
  | 'copy-action'
  | 'move-action'
  | 'delete-action'
  | 'delete-condition-action'
  | 'pack-action'
  | 'backup-action'
  | 'retention-action'
  | 'wait-action';

/**
 * The schedule a new "Zeitplan" trigger starts with (daily at 02:00). One
 * constant for what the picker shows and what is stored (review 2026-11-12
 * #33: the picker showed it, nothing stored it, the save was refused).
 */
export const DEFAULT_SCHEDULE_CRON = '0 2 * * *';

/** Condition on a pipeline edge. */
export type EdgeCondition = 'always' | 'on-success' | 'on-failure';

/** Available destination types (maps to Location.type). */
export type DestType = 'local' | 'ftp' | 'sftp';

/** Live run status for pipeline nodes (set during workflow execution). */
export type NodeRunStatus = 'pending' | 'running' | 'success' | 'error' | 'cancelled' | 'skipped';

/** Data payload stored on each React Flow node. */
export interface PipelineNodeData extends Record<string, unknown> {
  category: NodeCategory;
  nodeType: string;
  label: string;
  icon: string;
  config: Record<string, unknown>;
  isConfigured: boolean;
  /** Live run status — set during workflow execution, undefined when idle. */
  runStatus?: NodeRunStatus;
  /**
   * The action node `decompilePipeline` puts between a Job's source and
   * destination. It stands for the job's own sync (its mode lives in
   * `PipelineMetadata.jobSettings`), not for a workflow copy step, so it does
   * not send the graph to the Workflow API (review 2026-11-12 #6).
   */
  jobPrimary?: boolean;
}

/** Configuration field definition for the node config panel. */
export interface ConfigField {
  key: string;
  labelKey: string;
  type: 'text' | 'number' | 'password' | 'checkbox' | 'select' | 'path';
  placeholder?: string;
  required?: boolean;
  defaultValue?: unknown;
  options?: Array<{ value: string; labelKey: string }>;
  /**
   * Values `select`-type fields used to offer but no longer do (e.g.
   * pack-action's format field dropping '7z' in Task 7). A stored config
   * whose value matches a `legacyOptions` entry — not the current `options`
   * — is rendered as a disabled option carrying that value, so the select
   * shows the actual stored value instead of falling back to whichever
   * option happens to be first. Without this, a removed option makes a
   * *configured* node look unconfigured: nothing selected, no error, no
   * badge — and the obvious "fix" (picking any visible option) silently
   * overwrites a setting the user never meant to touch.
   */
  legacyOptions?: Array<{ value: string; labelKey: string }>;
  /**
   * i18n key for a persistent help line rendered under the field, wired via
   * `aria-describedby`. Use this — not `placeholder`, which disappears once
   * the field has a value or is focused — for any field whose meaning
   * changes when it is left empty (e.g. the retention node's `destDir`:
   * empty is a deliberate "prune every destination in this workflow", not
   * an unset value).
   */
  hintKey?: string;
  /**
   * Review 2026-11-12 (3) #80: the range the step schema accepts for a
   * `number` field (core `workflow-schemas.ts`). The input carries it, and
   * `validatePipeline` marks a node whose value is outside it.
   */
  min?: number;
  max?: number;
  /** Whole numbers only. */
  integer?: boolean;
  /** Only render this field when another field has a specific value. */
  dependsOn?: { key: string; value: unknown };
  /** If 'advanced', the field is placed in the collapsible Advanced section. */
  section?: 'advanced';
}

/** Definition of a node type in the registry. */
export interface NodeDefinition {
  type: string;
  category: NodeCategory;
  labelKey: string;
  descriptionKey: string;
  icon: string;
  configFields: ConfigField[];
  validPredecessors: NodeCategory[];
  /** Currently informational only — not enforced by getValidSuccessors(). */
  validSuccessors: NodeCategory[];
  /** Group name for organizing in suggestion popup (e.g. 'fileOps', 'transforms', 'flow', 'notify'). */
  group?: string;
  /** If true, this node is hidden unless "Show advanced actions" is enabled. */
  advanced?: boolean;
}

/** Data payload stored on each React Flow edge. */
export interface PipelineEdgeData extends Record<string, unknown> {
  condition: EdgeCondition;
}

/** Pipeline validation error. */
export interface PipelineError {
  /** Note: 'isolated-graph' is reserved for future use — not currently produced by validatePipeline(). */
  type:
    | 'no-source'
    | 'no-destination'
    | 'unconfigured'
    | 'disconnected'
    | 'cycle'
    | 'legacy-adapter'
    | 'needs-destination'
    | 'deletes-output'
    | 'invalid-value'
    | 'isolated-graph';
  nodeId?: string;
  messageKey: string;
}

/**
 * The settings of a loaded Job that the graph does not show: its sync mode
 * and options. Carried from `decompilePipeline` to `compilePipeline` so a
 * save keeps them (review 2026-11-12 #4).
 */
export interface PipelineJobSettings {
  type: JobType;
  options: JobOptions;
  /**
   * The loaded job's stored `filters.includeHidden`. A value equal to the
   * mode's default shows no filter node; without a filter node the save
   * writes the mode's default for a stored value and leaves an unset one
   * unset (review of fix run 4, #10).
   */
  includeHidden?: boolean;
}

/** Metadata for the pipeline (job name, description, triggers). */
export interface PipelineMetadata {
  name: string;
  description?: string;
  triggers: Array<{ type: string; cron?: string; debounceMs?: number }>;
  /**
   * The loaded entity's on/off state; a save keeps it. Absent for a new
   * pipeline, which is saved enabled (review 2026-11-12 #39).
   */
  enabled?: boolean;
  /** Present only when a Job was loaded. */
  jobSettings?: PipelineJobSettings;
}
