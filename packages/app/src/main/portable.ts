// ---------------------------------------------------------------------------
// SyncVault — "is this the portable build?" (review 2026-11-12 #113/#114/#126)
// ---------------------------------------------------------------------------
// electron-builder's portable wrapper unpacks the app into a folder below
// %TEMP% that the user owns and that is deleted on exit, and tells the app
// so through PORTABLE_EXECUTABLE_* variables. Such a process must not
// register itself for syncvault://, run the per-machine installer as an
// update, or elevate programs from its unpack folder.
// ---------------------------------------------------------------------------

export function isPortableBuild(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false;
  return Boolean(env['PORTABLE_EXECUTABLE_FILE'] || env['PORTABLE_EXECUTABLE_DIR']);
}
