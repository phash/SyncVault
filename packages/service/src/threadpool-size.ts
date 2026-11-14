// ---------------------------------------------------------------------------
// SyncVault — libuv thread pool size (review 2026-11-12 #19)
// ---------------------------------------------------------------------------
// Side-effect module: the FIRST import of every entry point. libuv reads
// UV_THREADPOOL_SIZE once, when the pool is first used, so it must be set
// before any import starts async fs, dns or crypto work.
//
// The default pool has 4 threads, and a sync run keeps 4 whole-file
// `copyFile` calls in flight — each one holds a thread until the file is
// copied (minutes for a VM image on a NAS). Every other async fs call then
// waits in the queue: another job's drive probe ran out its 30 s timer there
// and a healthy drive was reported as unreachable. Imports nothing.
// ---------------------------------------------------------------------------

/** Room for a few overlapping runs' copies plus probes, scans and checks. */
export const ENGINE_THREADPOOL_SIZE = 16;

/** Raise `UV_THREADPOOL_SIZE` to {@link ENGINE_THREADPOOL_SIZE}; a larger value stays. */
export function ensureThreadpoolSize(env: NodeJS.ProcessEnv = process.env): void {
  const current = Number(env['UV_THREADPOOL_SIZE']);
  if (Number.isInteger(current) && current >= ENGINE_THREADPOOL_SIZE) return;
  env['UV_THREADPOOL_SIZE'] = String(ENGINE_THREADPOOL_SIZE);
}

ensureThreadpoolSize();
