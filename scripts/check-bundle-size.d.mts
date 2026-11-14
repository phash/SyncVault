// Types for check-bundle-size.mjs, so the TypeScript specs can import it.

export interface Budget {
  name: string;
  pattern: RegExp;
  sample: string;
  maxKbGzip: number;
}

export interface Asset {
  file: string;
  normalised: string;
  rawBytes: number;
  gzipBytes: number;
}

export declare const BUDGETS: readonly Budget[];

export declare function evaluateBudgets(
  assets: readonly Asset[],
  budgets: readonly Budget[],
): {
  rows: Array<{ budget: Budget; hit: Asset | undefined }>;
  violations: Array<{
    budget: Budget;
    kind: 'missing' | 'over';
    actual?: Asset;
    overByKb?: string;
  }>;
  unmatched: Asset[];
};
