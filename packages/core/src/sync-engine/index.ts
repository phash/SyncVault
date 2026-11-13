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
export { hashEqualSizePairs } from './pair-hasher.js';
export type { PairHashOptions } from './pair-hasher.js';
export type { DiffPlan, DiffCalculatorOptions } from './diff-calculator.js';

export { SyncExecutor } from './sync-executor.js';
export type {
  SyncExecutorOptions,
  SyncExecutorResult,
  SyncExecutorFsOps,
} from './sync-executor.js';
export { PauseController } from './pause-controller.js';
export { sweepExecutorTempFiles, isExecutorTempName, EXECUTOR_TEMP_INFIX } from './temp-files.js';
export type { SweepTempFilesOptions, SweepTempFilesResult } from './temp-files.js';
export {
  findSyncRootOverlap,
  assertSyncRootsDisjoint,
  describeOverlap,
  SyncRootsOverlapError,
  SYNC_ROOTS_OVERLAP_CODE,
} from './root-overlap.js';
export type { SyncRootOverlap } from './root-overlap.js';
