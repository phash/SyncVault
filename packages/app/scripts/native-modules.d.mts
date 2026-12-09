// Types for native-modules.mjs, so the TypeScript specs can import it.

export declare const NATIVE_BINARIES: Readonly<Record<string, readonly string[]>>;
export declare const REBUILD_TIMEOUT_MS: number;

export declare function rebuildNativeModule(args: {
  mod: string;
  modDir: string;
  electronVersion: string;
  exec?: (command: string, options: object) => unknown;
}): 'rebuilt' | 'up-to-date' | 'no-binding';

export declare function rebuildAll(args: {
  mods: readonly string[];
  modsDir: string;
  electronVersion: string;
  rebuild?: (args: { mod: string; modDir: string; electronVersion: string }) => string;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}): string[];

export declare function packedExecutable(context: {
  appOutDir: string;
  electronPlatformName: string;
  packager: { executableName?: string; appInfo: { productFilename: string } };
}): string;

export declare function verifyPackagedNatives(args: {
  appOutDir: string;
  platform: string;
  abi: string;
}): string[];

export declare const FORBIDDEN_PACKAGES: readonly string[];

export declare function verifyPackedContents(args: {
  appOutDir: string;
  asarEntries: readonly string[];
}): string[];

export declare function verifyCommandFolder(args: {
  appOutDir: string;
  platform: string;
}): string[];

export declare const PACKED_WORKSPACES: readonly string[];

export declare function verifyPackedDependencies(args: {
  readJson: (
    asarPath: string,
  ) => { version?: string; dependencies?: Record<string, string> } | undefined;
  workspaces?: readonly string[];
}): string[];

export declare function afterPack(
  context: {
    appOutDir: string;
    electronPlatformName: string;
    packager?: { executableName?: string; appInfo: { productFilename: string } };
  },
  options?: {
    abi?: string;
    asarEntries?: readonly string[];
    readPackedJson?: (
      asarPath: string,
    ) => { version?: string; dependencies?: Record<string, string> } | undefined;
  },
): Promise<void>;

export declare function asarEntryPath(entry: string, separator?: string): string;
export declare function asarJsonReader(
  appOutDir: string,
): Promise<
  (entry: string) => { version?: string; dependencies?: Record<string, string> } | undefined
>;
