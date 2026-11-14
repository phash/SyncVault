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

export interface WorkspaceCopy extends OverrideCopy {
  /** The workspace package that needs it, e.g. `@syncvault/service`. */
  workspace: string;
  /** Destination: `<appNodeModules>/<workspace>/node_modules/<name>`. */
  to: string;
}

export declare function planWorkspaceCopies(args: {
  rootDir: string;
  appNodeModules: string;
  workspaceDirs: readonly string[];
  exclude?: readonly string[];
  onHoisted?: (workspace: string, name: string, version: string) => void;
}): WorkspaceCopy[];

export declare function findStaleDist(pkgDir: string): string[];
