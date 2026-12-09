// ---------------------------------------------------------------------------
// SyncVault — the elevated `syncvault <args>` hop (F5)
// ---------------------------------------------------------------------------
// Start-Process joins -ArgumentList with spaces and the shim's node parses the
// line with the MSVC rules: a backslash run before a `"` is halved, so
// `"E:\"` arrived as `E:"` followed by the NEXT argument. Trailing
// backslashes are doubled before the closing quote.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());

const userData = vi.hoisted(() => ({ path: '/tmp' }));
// The 0.12.0 Windows VM gate: the asynchronous decrypt could not read the
// DPAPI blob 0.11.2 had written with the synchronous API, and every paired
// user fell back to needs-pairing. The mock keeps the two formats apart, so
// a switch to the async API without a fallback fails these tests.
const safeStorage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(() => false),
  encryptString: vi.fn((plain: string) => Buffer.from(`sync:${plain}`)),
  decryptString: vi.fn((data: Buffer) => {
    const text = data.toString();
    if (!text.startsWith('sync:')) {
      throw new Error(
        'Error while decrypting the ciphertext provided to safeStorage.decryptString.',
      );
    }
    return text.slice('sync:'.length);
  }),
  isAsyncEncryptionAvailable: vi.fn(async () => true),
  encryptStringAsync: vi.fn(async (plain: string) => Buffer.from(`async:${plain}`)),
  decryptStringAsync: vi.fn(async (data: Buffer) => {
    const text = data.toString();
    if (!text.startsWith('async:')) throw new Error('async decrypt: unknown blob');
    return { result: text.slice('async:'.length), shouldReEncrypt: false };
  }),
}));
vi.mock('electron', () => ({
  app: { getPath: () => userData.path },
  safeStorage,
}));
vi.mock('node:child_process', () => ({ execFile, default: { execFile } }));

const handoverDir = vi.hoisted(() => ({ path: '' }));
const folders = vi.hoisted(() => ({ list: ['D:\\Daten'] }));
vi.mock('@syncvault/service/client', () => ({
  collectConfiguredFolders: () => folders.list,
  verifyServiceIdentity: vi.fn(),
  pairingFilePath: (sid: string) => `${handoverDir.path}/${sid}.json`,
  ownedFileReadScript: () => 'script',
  parseOwnedFileRead: () => null,
  ACL_TARGET_ENV: 'SV_ACL_TARGET',
  serviceSid: () => 'S-1-5-80-1',
  // Field feedback 2026-12 #8: the shared role table — no folder named here.
  folderRights: () => new Map(),
  rightFor: () => 'modify',
}));

import {
  createPairingDeps,
  currentHardeningStatus,
  elevatedArgumentLine,
  findUnreachableAfterConnect,
  isServiceRegistered,
  QUICK_COMMAND_TIMEOUT_MS,
  isMappedNetworkDrive,
  runElevatedCli,
  ServiceCheckUndecidedError,
} from './service-pairing-deps.js';
import { verifyServiceIdentity } from '@syncvault/service/client';
import {
  markServiceIdentityUnverified,
  setPairedClient,
  VERIFICATION_TTL_MS,
} from './service-identity.js';

type ExecCallback = (err: unknown, stdout: string) => void;

describe('elevatedArgumentLine (F5)', () => {
  it('doubles trailing backslashes so a drive root does not escape its quote', () => {
    expect(elevatedArgumentLine(['service', 'grant', 'E:\\', 'C:\\Meine Fotos'])).toBe(
      '"service" "grant" "E:\\\\" "C:\\Meine Fotos"',
    );
  });

  it('leaves inner backslashes alone and doubles every trailing one', () => {
    expect(elevatedArgumentLine(['C:\\a\\b\\\\'])).toBe('"C:\\a\\b\\\\\\\\"');
  });

  it('escapes a quote and the backslashes before it (MSVC rules)', () => {
    expect(elevatedArgumentLine(['a\\"b'])).toBe('"a\\\\\\"b"');
  });
});

describe('runElevatedCli (F5)', () => {
  beforeEach(() => {
    execFile.mockReset();
    execFile.mockImplementation(
      (_f: string, _a: string[], _o: unknown, cb: (e: null, out: string) => void) => cb(null, ''),
    );
  });

  it('hands SV_ARGS to PowerShell with the drive root intact', async () => {
    await expect(runElevatedCli(['service', 'grant', 'E:\\', 'C:\\Meine Fotos'])).resolves.toBe(0);
    const opts = execFile.mock.calls[0]![2] as { env: Record<string, string> };
    expect(opts.env['SV_ARGS']).toBe('"service" "grant" "E:\\\\" "C:\\Meine Fotos"');
  });

  // Review 2026-11-12 #149: the elevated cmd.exe ran the user's
  // HKCU\Software\Microsoft\Command Processor\AutoRun with admin rights.
  it('starts the shim through cmd.exe /d, still passing every value as an env var', async () => {
    await runElevatedCli(['service', 'grant', 'C:\\Meine Fotos']);
    const [, args, opts] = execFile.mock.calls[0]! as [
      string,
      string[],
      { env: Record<string, string> },
    ];
    const script = args.at(-1) ?? '';
    expect(script).toContain('-FilePath $env:SV_CMD');
    expect(opts.env['SV_CMD']).toMatch(/System32\\cmd\.exe$/i);
    expect(script).toContain(
      "('/d /s /c ' + $q + $q + $env:SV_SHIM + $q + ' ' + $env:SV_ARGS + $q)",
    );
    expect(script).toContain('$q = [char]34');
    expect(script).not.toContain('"');
    expect(opts.env['SV_SHIM']).toMatch(/syncvault\.cmd$/);
    // Nothing spliced into the PowerShell source.
    expect(script).not.toContain('Meine Fotos');
  });
});

// Review 2026-11-12 #17: the start awaited sc.exe with a 10-minute timeout.
describe('isServiceRegistered', () => {
  beforeEach(() => {
    execFile.mockReset();
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    return () => Object.defineProperty(process, 'platform', { value: original });
  });

  const timedOut = (): Error => Object.assign(new Error('timeout'), { killed: true });

  it('asks sc.exe with a short timeout', async () => {
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
      cb(null, ''),
    );
    await expect(isServiceRegistered()).resolves.toBe(true);
    const opts = execFile.mock.calls[0]![2] as { timeout: number };
    expect(opts.timeout).toBe(QUICK_COMMAND_TIMEOUT_MS);
    expect(QUICK_COMMAND_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });

  it('reads "service does not exist" (exit 1060) as not registered', async () => {
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
      cb(Object.assign(new Error('x'), { code: 1060 }), ''),
    );
    await expect(isServiceRegistered()).resolves.toBe(false);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('retries once after a timeout', async () => {
    execFile
      .mockImplementationOnce((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
        cb(timedOut(), ''),
      )
      .mockImplementationOnce((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
        cb(null, ''),
      );
    await expect(isServiceRegistered()).resolves.toBe(true);
  });

  // M14: "could not ask" must never read as "not registered" — the app would
  // start its own server next to a registered service.
  it('never reads two timeouts as "not registered"', async () => {
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
      cb(timedOut(), ''),
    );
    await expect(isServiceRegistered()).rejects.toBeInstanceOf(ServiceCheckUndecidedError);
    expect(execFile).toHaveBeenCalledTimes(2);
  });
});

describe('runElevatedCli timeout', () => {
  // Review 2026-11-12 #59: killing the unelevated waiter after 10 minutes
  // never stopped the elevated reconfigure — the app reported a failure
  // while the switch went on. The person at the UAC prompt and the elevated
  // process own the duration.
  it('sets no timeout — the elevated process and the UAC prompt own the duration', async () => {
    execFile.mockReset();
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: ExecCallback) =>
      cb(null, ''),
    );
    await runElevatedCli(['service', 'pair']);
    const opts = execFile.mock.calls[0]![2] as { timeout: number };
    expect(opts.timeout).toBe(0);
  });
});

describe('findUnreachableAfterConnect', () => {
  afterEach(() => setPairedClient(null));

  it('bounds every request to the service', async () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    setPairedClient({ clientId: 'c', token: 'tok' });
    const fetchMock = vi.fn(
      async (_input: unknown, _init?: RequestInit) =>
        new Response(JSON.stringify({ data: { access: 'no-access' } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(findUnreachableAfterConnect('http://127.0.0.1:7432')).resolves.toEqual([
        'D:\\Daten',
      ]);
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
      for (const [, init] of fetchMock.mock.calls) {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
      }
    } finally {
      vi.unstubAllGlobals();
      Object.defineProperty(process, 'platform', { value: original });
    }
  });

  // Review 2026-11-12 #26: the scan captured the token once and kept
  // sending it after the connection was lost and the listener unproven.
  for (const verdict of ['mismatch', 'unreachable'] as const) {
    it(`sends no token after the listener is unverified and answers ${verdict}`, async () => {
      const original = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      folders.list = ['D:\\A', 'D:\\B', 'D:\\C'];
      setPairedClient({ clientId: 'c', token: 'T' });
      vi.mocked(verifyServiceIdentity).mockResolvedValue(verdict);
      const sentAfterLoss: string[] = [];
      let lost = false;
      const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (lost && auth !== null) sentAfterLoss.push(auth);
        if (init?.method === 'POST' && !lost) {
          lost = true;
          markServiceIdentityUnverified();
        }
        return new Response(JSON.stringify({ data: { access: 'no-access' } }), { status: 200 });
      });
      vi.stubGlobal('fetch', fetchMock);
      try {
        // Review of fix run 4: a partial list (empty when /api/jobs was
        // already withheld) replaced the correct earlier one. An aborted
        // scan rejects; the callers keep the list they have.
        await expect(findUnreachableAfterConnect('http://127.0.0.1:7432')).rejects.toThrow(
          /withheld/,
        );
        expect(sentAfterLoss).toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(3);
      } finally {
        folders.list = ['D:\\Daten'];
        vi.unstubAllGlobals();
        Object.defineProperty(process, 'platform', { value: original });
      }
    });
  }

  it('verifies the listener again once the verification has expired mid-scan', async () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    folders.list = ['D:\\A', 'D:\\B'];
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    setPairedClient({ clientId: 'c', token: 'T' });
    const verify = vi.mocked(verifyServiceIdentity);
    verify.mockReset();
    verify.mockResolvedValue('verified');
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') clock += VERIFICATION_TTL_MS + 1;
      return new Response(JSON.stringify({ data: { access: 'ok' } }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await findUnreachableAfterConnect('http://127.0.0.1:7432');
      expect(verify).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      folders.list = ['D:\\Daten'];
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      Object.defineProperty(process, 'platform', { value: original });
    }
  });
});

// Review 2026-11-12 #21: an unpaired user spawned whoami.exe and a full
// PowerShell every 30 s for a hand-over file that does not exist.
describe('pairing deps without a hand-over file', () => {
  const SID = 'S-1-5-21-1-2-3-1001';
  beforeEach(() => {
    execFile.mockReset();
    execFile.mockImplementation((file: string, _a: string[], _o: unknown, cb: ExecCallback) =>
      cb(null, file.toLowerCase().endsWith('whoami.exe') ? `"pc\\u","${SID}"` : ''),
    );
    handoverDir.path = `/nonexistent-sv-${process.pid}`;
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    return () => Object.defineProperty(process, 'platform', { value: original });
  });

  const spawned = (name: string): number =>
    execFile.mock.calls.filter((c) => String(c[0]).toLowerCase().endsWith(name)).length;

  it('asks whoami.exe once per process, not on every connect', async () => {
    const first = await createPairingDeps();
    const second = await createPairingDeps();
    expect(await first.currentUserSid()).toBe(SID);
    expect(await second.currentUserSid()).toBe(SID);
    expect(spawned('whoami.exe')).toBeLessThanOrEqual(1);
  });

  it('starts no PowerShell when the hand-over file does not exist', async () => {
    const deps = await createPairingDeps();
    expect(await deps.readHandover(SID)).toBeNull();
    expect(spawned('powershell.exe')).toBe(0);
  });
});

// The stored client token stays on the synchronous safeStorage API until
// WP13 (Electron 45) brings the async one WITH a fallback for old blobs.
describe('stored client token (sync safeStorage)', () => {
  let dir = '';
  beforeEach(async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    dir = await mkdtemp(path.join(tmpdir(), 'sv-pairing-store-'));
    userData.path = dir;
    safeStorage.isEncryptionAvailable.mockReturnValue(true);
    safeStorage.encryptString.mockClear();
    safeStorage.decryptString.mockClear();
  });
  afterEach(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(dir, { recursive: true, force: true });
    userData.path = '/tmp';
    safeStorage.isEncryptionAvailable.mockReturnValue(false);
  });

  async function storeFile(): Promise<string> {
    const path = await import('node:path');
    return path.join(dir, 'service-client.bin');
  }
  async function errorLog(): Promise<string> {
    const { readFile } = await import('node:fs/promises');
    const path = await import('node:path');
    return readFile(path.join(dir, 'service-error.log'), 'utf8').catch(() => '');
  }

  it('reads a client token 0.11.2 stored with the synchronous API', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(
      await storeFile(),
      safeStorage.encryptString(JSON.stringify({ clientId: 'c1', token: 't1' })),
    );
    const deps = await createPairingDeps();
    expect(await deps.readStoredClient()).toEqual({ clientId: 'c1', token: 't1' });
  });

  it('stores the client encrypted and reads it back', async () => {
    const deps = await createPairingDeps();
    await deps.storeClient({ clientId: 'c1', token: 't1' });
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(await storeFile(), 'utf8');
    expect(raw.startsWith('sync:')).toBe(true);
    expect(await deps.readStoredClient()).toEqual({ clientId: 'c1', token: 't1' });
  });

  it('writes and reads nothing without encryption', async () => {
    safeStorage.isEncryptionAvailable.mockReturnValue(false);
    const deps = await createPairingDeps();
    await deps.storeClient({ clientId: 'c1', token: 't1' });
    const { stat } = await import('node:fs/promises');
    await expect(stat(await storeFile())).rejects.toThrow();
    expect(await deps.readStoredClient()).toBeNull();
    expect(safeStorage.encryptString).not.toHaveBeenCalled();
  });

  it('logs a stored token it cannot decrypt, without the token', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(await storeFile(), 'async:{"clientId":"c1","token":"secret-t1"}');
    const deps = await createPairingDeps();
    expect(await deps.readStoredClient()).toBeNull();
    const log = await errorLog();
    expect(log).toContain('service-client.bin');
    expect(log).toContain('decrypt');
    expect(log).not.toContain('secret-t1');
  });

  it('logs a decrypted token that is not valid JSON, without its text', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(await storeFile(), 'sync:secret-t1-not-json');
    const deps = await createPairingDeps();
    expect(await deps.readStoredClient()).toBeNull();
    const log = await errorLog();
    expect(log).toContain('service-client.bin');
    expect(log).not.toContain('secret-t1');
  });

  it('logs nothing while no token was ever stored', async () => {
    const deps = await createPairingDeps();
    expect(await deps.readStoredClient()).toBeNull();
    expect(await errorLog()).toBe('');
  });
});

// Review 2026-11-12 #20: service mode needs only the pairing and ACL helpers;
// the full entry loads Fastify, every route, winston and the core barrel.
describe('service-mode imports', () => {
  it('service-pairing-deps loads only the light client entry of the service', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const src = readFileSync(path.join(__dirname, 'service-pairing-deps.ts'), 'utf8');
    expect(src).not.toMatch(/import\('@syncvault\/service'\)/);
    expect(src).toMatch(/import\('@syncvault\/service\/client'\)/);
  });
});

// Review 2026-11-12 #80
describe('isMappedNetworkDrive', () => {
  it('is true when the drive root resolves to a share', async () => {
    const realpath = vi.fn(async (p: string) => (p === 'M:\\' ? '\\\\nas\\backup' : p));
    expect(await isMappedNetworkDrive('M:\\Backup\\2026', realpath)).toBe(true);
    expect(realpath).toHaveBeenCalledWith('M:\\');
  });

  it('is false for a local drive, a share path and a root that cannot be resolved', async () => {
    const realpath = vi.fn(async (p: string) => {
      if (p === 'X:\\') throw new Error('ENOENT');
      return p;
    });
    expect(await isMappedNetworkDrive('D:\\Daten', realpath)).toBe(false);
    expect(await isMappedNetworkDrive('X:\\gone', realpath)).toBe(false);
    expect(await isMappedNetworkDrive('\\\\nas\\share', realpath)).toBe(false);
  });
});

// Review 2026-11-12 #114: /health never gets a credential (hard rule).
describe('currentHardeningStatus', () => {
  it('asks /health without a token and the API with the verified one', async () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    folders.list = [];
    setPairedClient({ clientId: 'c', token: 'tok' });
    const fetchMock = vi.fn(async (input: unknown, _init?: RequestInit) =>
      String(input).endsWith('/health')
        ? new Response(JSON.stringify({ serviceAccount: 'localsystem' }), { status: 200 })
        : new Response(JSON.stringify({ data: [] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      await currentHardeningStatus('http://127.0.0.1:7432');
      const auth = new Map(
        fetchMock.mock.calls.map(([url, init]) => [
          String(url).replace('http://127.0.0.1:7432', ''),
          new Headers(init?.headers).get('authorization'),
        ]),
      );
      expect(auth.get('/health')).toBeNull();
      expect(auth.get('/api/jobs')).toBe('Bearer tok');
      expect(auth.get('/api/workflows')).toBe('Bearer tok');
      expect(auth.get('/api/settings/backup-staging')).toBe('Bearer tok');
    } finally {
      folders.list = ['D:\\Daten'];
      setPairedClient(null);
      vi.unstubAllGlobals();
      Object.defineProperty(process, 'platform', { value: original });
    }
  });
});
