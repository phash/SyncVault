// Types for workspace-overrides.mjs, so the TypeScript specs can import it.

export interface OverrideCopy {
  name: string;
  version: string;
  dir: string;
}

export declare function findPackageDir(
  fromDir: string,
  name: string,
  rootDir: string,
): string | undefined;

export declare function resolveWorkspaceOverrides(args: {
  rootDir: string;
  workspaceDir: string;
  names: readonly string[];
  onHoisted?: (name: string, version: string) => void;
}): OverrideCopy[];

export declare function findStaleDist(pkgDir: string): string[];
