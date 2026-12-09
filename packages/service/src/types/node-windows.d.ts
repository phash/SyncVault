// Ambient type declaration for `node-windows`.
//
// node-windows is an optional dependency — it only installs on Windows
// and we lazy-import it. The package does not ship its own types and
// there is no @types/node-windows. We declare the minimal surface we
// actually use in `cli.ts installWindowsService / uninstallWindowsService`
// so `tsc --strict` stops complaining about implicit `any`.
//
// If we ever need more of the node-windows API, extend this declaration
// rather than installing a maintained type package (there isn't one).

declare module 'node-windows' {
  export interface ServiceOptions {
    name: string;
    description?: string;
    script: string;
    nodeOptions?: string[];
    env?: Array<{ name: string; value: string }>;
    stopparentfirst?: boolean;
    /** winsw `<logpath>`; defaults to winsw's own folder. */
    logpath?: string;
    /**
     * winsw `<workingdirectory>`; defaults to the installing process's cwd.
     * camelCase: `daemon.js` reads `config.workingDirectory` and ignores a
     * lowercase key (WP9 — the field's service ran in the admin's profile).
     */
    workingDirectory?: string;
    wait?: number;
    grow?: number;
    logOnAs?: { account?: string; password?: string };
  }

  export class Service {
    constructor(options: ServiceOptions);
    on(
      event:
        | 'install'
        | 'alreadyinstalled'
        | 'uninstall'
        | 'alreadyuninstalled'
        | 'start'
        | 'stop'
        | 'error',
      listener: (err?: unknown) => void,
    ): void;
    /**
     * Get — or, with an argument, SET — the directory node-windows keeps the
     * winsw wrapper, the service XML and the service logs in. Returns the
     * resolved `<dir>/daemon` path. Setting it is what keeps a packaged
     * install from trying to `mkdir` inside `app.asar`; see
     * `resolveServiceDaemonRoot` in `cli.ts`.
     */
    directory(dir?: string): string;
    install(): void;
    uninstall(): void;
    start(): void;
    stop(): void;
  }

  export class EventLogger {
    constructor(name: string);
    info(message: string, code?: number): void;
    warn(message: string, code?: number): void;
    error(message: string, code?: number): void;
  }

  /** The `child_process.exec` callback shape node-windows passes around. */
  export type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

  /** The subset of `child_process.exec` that `elevate` needs. */
  export type ExecLike = (
    command: string,
    options: Record<string, unknown>,
    callback: ExecCallback,
  ) => unknown;

  /**
   * `binaries.js#elevate`. `options` doubles as the callback when only two
   * arguments are given — node-windows's own `params()` helper allows it and
   * `cmd.js#isAdminUser` calls it that way.
   */
  export type ElevateFn = (
    command: string,
    options?: ExecCallback | Record<string, unknown>,
    callback?: ExecCallback,
  ) => void;

  export const elevate: ElevateFn;
  export function isAdminUser(callback: (isAdmin: boolean) => void): void;

  /**
   * The package's CommonJS `module.exports` object, reachable as the ESM
   * default export.
   *
   * This is NOT a convenience alias: it is the only writable handle on the
   * object `daemon.js` holds as `wincmd` (node-windows.js does
   * `module.exports = require('./binaries')` and then hangs `Service` and the
   * `cmd.js` helpers off the same object). An ES module namespace is
   * read-only, so `cli.ts`'s elevation patch has to go through here.
   *
   * Typed as possibly `undefined` because the CJS→ESM interop, not this
   * package, decides whether a default binding exists.
   */
  const nodeWindows: { elevate: ElevateFn } | undefined;
  export default nodeWindows;
}
