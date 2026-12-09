export { FileScanner, ScannedFileTree, getScanIssues, getFilteredPaths } from './file-scanner.js';
export type {
  FileInfo,
  FileTree,
  ScanOptions,
  ScanError,
  ScanIssues,
  ScannerFsOps,
} from './file-scanner.js';
export { DiffCalculator } from './diff-calculator.js';
export { hashEqualSizePairs, isDstShiftedPair } from './pair-hasher.js';
export type { PairHashOptions } from './pair-hasher.js';
export type { DiffPlan, DiffCalculatorOptions } from './diff-calculator.js';
export { buildComparePreview, DEFAULT_COMPARE_PREVIEW_MAX_ITEMS } from './compare-preview.js';
export type {
  ComparePreview,
  ComparePreviewItem,
  ComparePreviewKind,
  ComparePreviewSide,
  ComparePreviewTotals,
  ComparePreviewOptions,
} from './compare-preview.js';

export { SyncExecutor } from './sync-executor.js';
export type {
  SyncExecutorOptions,
  SyncExecutorResult,
  SyncExecutorFsOps,
} from './sync-executor.js';
export { PauseController } from './pause-controller.js';
export {
  sweepExecutorTempFiles,
  isExecutorTempName,
  EXECUTOR_TEMP_INFIX,
  isAccessProbeName,
  ACCESS_PROBE_PREFIX,
} from './temp-files.js';
export type { SweepTempFilesOptions, SweepTempFilesResult } from './temp-files.js';
export {
  findSyncRootOverlap,
  findUncAliasOverlap,
  assertSyncRootsDisjoint,
  describeOverlap,
  SyncRootsOverlapError,
  SYNC_ROOTS_OVERLAP_CODE,
} from './root-overlap.js';
export type { SyncRootOverlap, ShareAddressResolver } from './root-overlap.js';
