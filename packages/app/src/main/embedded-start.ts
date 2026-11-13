// ---------------------------------------------------------------------------
// SyncVault — starting the embedded server, all or nothing
// ---------------------------------------------------------------------------
// `createServer` opens the per-user database long before `listen` can fail
// (port taken, EACCES). Whoever holds a server that never listened holds an
// open DB and an engine that was never started — and the quit drain, the quit
// confirmation and the pre-update backup would all use it. So the caller gets
// a server only when it is really up; on any failure it is closed again here
// and the original error is thrown.
// ---------------------------------------------------------------------------

export interface EmbeddedServerLike {
  listen: (options: { port: number; host: string }) => Promise<unknown>;
  close: () => Promise<unknown>;
  repos: { settings: { get: (key: string) => string | null | undefined } };
  syncEngine: { start: (options?: { fireSystemStart?: boolean }) => void; stop: () => void };
}

export type EmbeddedStartPhase = 'createServer' | 'listen' | 'engineStart';

export interface EmbeddedStartDeps<S extends EmbeddedServerLike> {
  createServer: () => Promise<S>;
  listen: { port: number; host: string };
  /** Called once the server listens and has its auth token. */
  onToken: (token: string) => void;
  /** Startup breadcrumbs / timings (see startup-timing.ts). */
  trace?: {
    begin: (phase: EmbeddedStartPhase) => void;
    ok: (phase: EmbeddedStartPhase) => void;
    fail: (phase: EmbeddedStartPhase, code: string) => void;
  };
  /** How long the clean-up waits for `close()` after a failed start. */
  closeTimeoutMs?: number;
  /**
   * Review 2026-11-12 #73: false for every start after the first successful
   * one in this process (config restore, its rollback) — system start fires
   * once per process. Default true.
   */
  fireSystemStart?: boolean;
}

const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;

function errorCode(err: unknown): string {
  if (err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return 'error';
}

async function discard(server: EmbeddedServerLike, closeTimeoutMs: number): Promise<void> {
  try {
    server.syncEngine.stop();
  } catch {
    /* best-effort: the start error is the one that is reported */
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      server.close(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, closeTimeoutMs);
      }),
    ]);
  } catch {
    /* best-effort */
  } finally {
    clearTimeout(timer);
  }
}

export async function startEmbedded<S extends EmbeddedServerLike>(
  deps: EmbeddedStartDeps<S>,
): Promise<S> {
  let server: S | null = null;
  let phase: EmbeddedStartPhase = 'createServer';
  const enter = (next: EmbeddedStartPhase): void => {
    phase = next;
    deps.trace?.begin(next);
  };
  try {
    enter('createServer');
    server = await deps.createServer();
    deps.trace?.ok('createServer');

    enter('listen');
    await server.listen(deps.listen);
    deps.trace?.ok('listen');

    enter('engineStart');
    const token = server.repos.settings.get('auth_token');
    if (!token) throw new Error('Embedded service did not generate an auth token');
    server.syncEngine.start({ fireSystemStart: deps.fireSystemStart ?? true });
    // Review 2026-11-12 #41: published only once the server really runs; a
    // server discarded below never hands its token out.
    deps.onToken(token);
    deps.trace?.ok('engineStart');
    return server;
  } catch (err) {
    deps.trace?.fail(phase, errorCode(err));
    if (server !== null) await discard(server, deps.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS);
    throw err;
  }
}
