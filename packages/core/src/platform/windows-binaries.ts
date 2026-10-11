// ---------------------------------------------------------------------------
// SyncVault — absolute paths to the Windows system tools we spawn
// ---------------------------------------------------------------------------
// SEC-21 (review 2026-10-03): `execFileSync('sc', …)` / `'net'` /
// `'powershell.exe'` let Windows resolve the program through the CURRENT
// DIRECTORY before PATH. An elevated `syncvault service install` run from a
// Downloads folder holding a planted `sc.exe` executed it as Administrator.
// Every system tool is spawned by its absolute System32 path instead.
//
// Lives in core since 0.10.4: the backup step locks down its private work
// folder with icacls / PowerShell and must follow the same rule. The service
// re-exports it from `packages/service/src/windows-binaries.ts`.
// ---------------------------------------------------------------------------

import path from 'node:path';

/** `%SystemRoot%`, if it is a plausible absolute Windows path; else `C:\Windows`. */
function systemRoot(env: NodeJS.ProcessEnv): string {
  const candidate = env['SystemRoot'] ?? env['windir'];
  return candidate !== undefined &&
    path.win32.isAbsolute(candidate) &&
    /^[A-Za-z]:\\/.test(candidate)
    ? candidate
    : 'C:\\Windows';
}

/** `<SystemRoot>\System32\<name>` — e.g. `net.exe`, `sc.exe`, `icacls.exe`. */
export function system32Binary(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(systemRoot(env), 'System32', name);
}

/** Windows PowerShell 5.1, which ships with every supported Windows. */
export function windowsPowerShell(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(
    systemRoot(env),
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}
