// Types for write-report-config.mjs, so the TypeScript specs can import it.

export declare function writeReportConfig(args: {
  env: Readonly<Record<string, string | undefined>>;
  homeDir: string;
  outFile: string;
}): { written: boolean; source: 'env' | 'file' | null };
