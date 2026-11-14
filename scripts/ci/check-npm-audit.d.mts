// Types for check-npm-audit.mjs, so the TypeScript specs can import it.

export interface AuditVia {
  severity?: string;
  url?: string;
  title?: string;
  source?: number | string;
}

export interface AuditReport {
  vulnerabilities?: Record<
    string,
    { severity: string; via?: ReadonlyArray<AuditVia | string>; nodes?: readonly string[] }
  >;
}

export declare const ALLOWLIST: ReadonlyMap<string, string>;
export declare const SHIPPED_ALLOWLIST: ReadonlyMap<string, string>;
export declare const RENDERER_BUNDLED: ReadonlySet<string>;
export declare const BLOCKING_ALL: ReadonlySet<string>;
export declare const BLOCKING_SHIPPED: ReadonlySet<string>;

export declare function evaluateAudit(
  report: AuditReport,
  options: { blocking: ReadonlySet<string>; allowlist: ReadonlyMap<string, string> },
): {
  offending: Array<{ id: string; title?: string; url?: string; severity?: string }>;
  accepted: Set<string>;
};

export declare function evaluateBundledAudit(
  report: AuditReport,
  options: {
    bundled: ReadonlySet<string>;
    blocking: ReadonlySet<string>;
    allowlist: ReadonlyMap<string, string>;
  },
): {
  offending: Array<{ id: string; title?: string; url?: string; severity?: string }>;
  accepted: Set<string>;
};

export declare function auditCommand(
  args: readonly string[],
  env?: Record<string, string | undefined>,
): { file: string; args: string[]; shell: boolean };
