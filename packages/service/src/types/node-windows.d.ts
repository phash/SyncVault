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
    wait?: number;
    grow?: number;
    logOnAs?: { account?: string; password?: string };
  }

  export class Service {
    constructor(options: ServiceOptions);
    on(
      event: 'install' | 'alreadyinstalled' | 'uninstall' | 'start' | 'stop' | 'error',
      listener: (err?: unknown) => void,
    ): void;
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
}
