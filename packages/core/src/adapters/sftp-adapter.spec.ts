// ---------------------------------------------------------------------------
// SyncVault — SftpAdapter Tests (full mock-based)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

// ---------------------------------------------------------------------------
// Module-level mock state (referenced by the class inside vi.mock)
// ---------------------------------------------------------------------------

const callbacks: Record<string, ((...args: unknown[]) => void) | undefined> = {};

const sftpState = { err: null as Error | null };

export const mockSftp = {
  readdir: vi.fn(),
  createReadStream: vi.fn(),
  createWriteStream: vi.fn(),
  unlink: vi.fn(),
  stat: vi.fn(),
  mkdir: vi.fn(),
};

const mockClientEnd = vi.fn();

// capturedHostVerifier is set each time mockClientConnect is called so
// individual tests can invoke it with a synthetic key buffer.
let capturedHostVerifier: ((keyHash: Buffer, callback: (ok: boolean) => void) => void) | undefined;

const mockClientConnect = vi.fn(
  (opts: { hostVerifier?: (keyHash: Buffer, callback: (ok: boolean) => void) => void }) => {
    capturedHostVerifier = opts?.hostVerifier;
  },
);
const mockClientSftp = vi.fn((cb: (err: Error | null, sftp: unknown) => void) => {
  cb(sftpState.err, sftpState.err ? null : mockSftp);
});

// ---------------------------------------------------------------------------
// Mock ssh2 using a proper class (matches the S3 adapter test pattern)
// ---------------------------------------------------------------------------

vi.mock('ssh2', () => {
  class MockSSHClient {
    on(event: string, cb: (...args: unknown[]) => void): this {
      callbacks[event] = cb;
      return this;
    }
    connect = mockClientConnect;
    end = mockClientEnd;
    sftp = mockClientSftp;
  }
  return { Client: MockSSHClient };
});

import {
  SftpAdapter,
  HostKeyUnknownError,
  HostKeyChangedError,
  formatSshFingerprint,
} from './sftp-adapter.js';
import type { StructuredLogger } from './sftp-adapter.js';
import type { KnownHostsRepository, KnownHost } from '../db/repositories/known-hosts-repository.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function triggerReady(): void {
  callbacks['ready']?.();
}
function triggerError(err: Error): void {
  callbacks['error']?.(err);
}
function setSftpError(err: Error | null): void {
  sftpState.err = err;
}

function makeReadableStream(data: Buffer[], error?: Error): EventEmitter {
  const emitter = new EventEmitter();
  setImmediate(() => {
    if (error) {
      emitter.emit('error', error);
    } else {
      for (const chunk of data) emitter.emit('data', chunk);
      emitter.emit('end');
    }
  });
  return emitter;
}

function makeWritableStream(error?: Error): EventEmitter & { end: (content?: Buffer) => void } {
  const emitter = new EventEmitter() as EventEmitter & { end: (content?: Buffer) => void };
  emitter.end = (_content?: Buffer) => {
    setImmediate(() => {
      if (error) {
        emitter.emit('error', error);
      } else {
        emitter.emit('close');
      }
    });
  };
  return emitter;
}

async function connectAdapter(adapter: SftpAdapter): Promise<void> {
  const p = adapter.connect();
  triggerReady();
  await p;
}

/**
 * Minimal in-memory stand-in for a KnownHostsRepository.
 *
 * By default `find()` returns null (unknown host), so tests that actually
 * exercise hostVerifier must either pre-populate it via `approve()` or use
 * `makePermissiveKnownHostsRepo()` which auto-approves whatever it sees.
 */
function makeKnownHostsRepo(): KnownHostsRepository {
  const store = new Map<string, KnownHost>();
  const key = (h: string, p: number): string => `${h}:${p}`;
  return {
    find: (host: string, port: number): KnownHost | null => store.get(key(host, port)) ?? null,
    approve: (host: string, port: number, fingerprint: string, keyType: string): void => {
      store.set(key(host, port), {
        id: store.size + 1,
        host,
        port,
        fingerprint,
        keyType,
        approvedAt: Date.now(),
      });
    },
    remove: (host: string, port: number): void => {
      store.delete(key(host, port));
    },
    findAll: (): KnownHost[] => Array.from(store.values()),
  } as unknown as KnownHostsRepository;
}

/**
 * Creates a fresh mock StructuredLogger for each test.
 */
function createMockLogger(): StructuredLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SftpAdapter', () => {
  let adapter: SftpAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    setSftpError(null);
    capturedHostVerifier = undefined;
    // reset callbacks
    for (const key of Object.keys(callbacks)) delete callbacks[key];
    // restore default sftp mock behavior
    mockClientSftp.mockImplementation((cb: (err: Error | null, sftp: unknown) => void) => {
      cb(sftpState.err, sftpState.err ? null : mockSftp);
    });
    // restore mockClientConnect to capture hostVerifier from options
    mockClientConnect.mockImplementation(
      (opts: { hostVerifier?: (keyHash: Buffer, callback: (ok: boolean) => void) => void }) => {
        capturedHostVerifier = opts?.hostVerifier;
      },
    );
    adapter = new SftpAdapter(
      {
        host: 'sftp.example.com',
        port: 22,
        username: 'user',
        password: 'pass',
      },
      makeKnownHostsRepo(),
    );
  });

  // ── Constructor ──────────────────────────────────────────────────────────

  describe('constructor', () => {
    it('should instantiate with password config', () => {
      expect(adapter).toBeInstanceOf(SftpAdapter);
    });

    it('should instantiate with private key config', () => {
      const a = new SftpAdapter(
        { host: 'host', port: 22, username: 'u', privateKey: 'key' },
        makeKnownHostsRepo(),
      );
      expect(a).toBeInstanceOf(SftpAdapter);
    });

    it('should throw when constructed without a KnownHostsRepository', () => {
      expect(
        () =>
          new SftpAdapter(
            { host: 'h', port: 22, username: 'u', password: 'p' },
            undefined as unknown as KnownHostsRepository,
          ),
      ).toThrow(/KnownHostsRepository/);
    });
  });

  // ── connect() ────────────────────────────────────────────────────────────

  describe('connect()', () => {
    it('should resolve when SSH ready and sftp() succeeds', async () => {
      const p = adapter.connect();
      triggerReady();
      await expect(p).resolves.toBeUndefined();
    });

    it('should reject when sftp() returns an error', async () => {
      const sftpErr = new Error('SFTP init failed');
      setSftpError(sftpErr);
      const p = adapter.connect();
      triggerReady();
      await expect(p).rejects.toThrow('SFTP init failed');
    });

    it('should reject when SSH connection emits error', async () => {
      const p = adapter.connect();
      triggerError(new Error('Connection refused'));
      await expect(p).rejects.toThrow('Connection refused');
    });

    it('ends the ssh client when the handshake fails (REL-08)', async () => {
      const p = adapter.connect();
      triggerError(new Error('Connection refused'));
      await expect(p).rejects.toThrow('Connection refused');
      // The client socket + listeners must be torn down, not leaked.
      expect(mockClientEnd).toHaveBeenCalled();
    });

    it('ends the ssh client when the sftp subsystem fails (REL-08)', async () => {
      setSftpError(new Error('SFTP init failed'));
      const p = adapter.connect();
      triggerReady();
      await expect(p).rejects.toThrow('SFTP init failed');
      expect(mockClientEnd).toHaveBeenCalled();
    });
  });

  // ── disconnect() ─────────────────────────────────────────────────────────

  describe('disconnect()', () => {
    it('should call sshClient.end()', async () => {
      await connectAdapter(adapter);
      adapter.disconnect();
      expect(mockClientEnd).toHaveBeenCalledOnce();
    });

    it('should clear the sftp session (next call throws)', async () => {
      await connectAdapter(adapter);
      adapter.disconnect();
      await expect(adapter.list('/')).rejects.toThrow('not connected');
    });
  });

  // ── not connected ────────────────────────────────────────────────────────

  describe('when not connected', () => {
    it('list() throws', () => expect(adapter.list('/')).rejects.toThrow('not connected'));
    it('read() throws', () => expect(adapter.read('/f')).rejects.toThrow('not connected'));
    it('write() throws', () =>
      expect(adapter.write('f.txt', Buffer.from('x'))).rejects.toThrow('not connected'));
    it('delete() throws', () => expect(adapter.delete('/f')).rejects.toThrow('not connected'));
    it('stat() throws', () => expect(adapter.stat('/f')).rejects.toThrow('not connected'));
    it('mkdir() throws', () => expect(adapter.mkdir('/d')).rejects.toThrow('not connected'));
  });

  // ── list() ───────────────────────────────────────────────────────────────

  describe('list()', () => {
    beforeEach(async () => {
      await connectAdapter(adapter);
    });

    it('should return file entries on success', async () => {
      mockSftp.readdir.mockImplementationOnce((_p: string, cb: (e: null, l: unknown[]) => void) =>
        cb(null, [
          { filename: 'file.txt', attrs: { mode: 0o100644, size: 42, mtime: 1700000000 } },
          { filename: 'dir', attrs: { mode: 0o40755, size: 0, mtime: 1700000001 } },
        ]),
      );
      const entries = await adapter.list('/remote');
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({ name: 'file.txt', isDirectory: false, size: 42 });
      expect(entries[0]?.mtime).toBe(1700000000 * 1000);
      expect(entries[1]).toMatchObject({ name: 'dir', isDirectory: true });
    });

    it('should default size/mtime to 0 when attrs are empty', async () => {
      mockSftp.readdir.mockImplementationOnce((_p: string, cb: (e: null, l: unknown[]) => void) =>
        cb(null, [{ filename: 'x.txt', attrs: {} }]),
      );
      const entries = await adapter.list('/');
      expect(entries[0]).toMatchObject({ size: 0, mtime: 0 });
    });

    it('should reject on readdir error', async () => {
      mockSftp.readdir.mockImplementationOnce((_p: string, cb: (e: Error) => void) =>
        cb(new Error('Permission denied')),
      );
      await expect(adapter.list('/root')).rejects.toThrow('Permission denied');
    });
  });

  // ── read() ───────────────────────────────────────────────────────────────

  describe('read()', () => {
    beforeEach(async () => {
      await connectAdapter(adapter);
    });

    it('should return file contents as Buffer', async () => {
      const stream = makeReadableStream([Buffer.from('hello'), Buffer.from(' world')]);
      mockSftp.createReadStream.mockReturnValueOnce(stream);
      const result = await adapter.read('/file.txt');
      expect(result.toString()).toBe('hello world');
    });

    it('should reject on stream error', async () => {
      const stream = makeReadableStream([], new Error('Read error'));
      mockSftp.createReadStream.mockReturnValueOnce(stream);
      await expect(adapter.read('/file.txt')).rejects.toThrow('Read error');
    });
  });

  // ── write() ──────────────────────────────────────────────────────────────

  describe('write()', () => {
    beforeEach(async () => {
      await connectAdapter(adapter);
    });

    it('should create parent dirs and upload nested file', async () => {
      mockSftp.mkdir.mockImplementation((_p: string, cb: (e: null) => void) => cb(null));
      const stream = makeWritableStream();
      mockSftp.createWriteStream.mockReturnValueOnce(stream);
      await expect(adapter.write('/a/b/c.txt', Buffer.from('data'))).resolves.toBeUndefined();
      expect(mockSftp.createWriteStream).toHaveBeenCalledWith('/a/b/c.txt');
    });

    it('should skip mkdir for root-level file (/file.txt)', async () => {
      const stream = makeWritableStream();
      mockSftp.createWriteStream.mockReturnValueOnce(stream);
      await expect(adapter.write('/file.txt', Buffer.from('data'))).resolves.toBeUndefined();
      expect(mockSftp.mkdir).not.toHaveBeenCalled();
    });

    it('should reject on write stream error', async () => {
      mockSftp.mkdir.mockImplementation((_p: string, cb: (e: null) => void) => cb(null));
      const stream = makeWritableStream(new Error('Write failed'));
      mockSftp.createWriteStream.mockReturnValueOnce(stream);
      await expect(adapter.write('/a/b/f.txt', Buffer.from('x'))).rejects.toThrow('Write failed');
    });

    it('tolerates a mkdir failure when the path already exists as a directory (FUNC-H-03)', async () => {
      const err = Object.assign(new Error('dir exists'), { code: '4' });
      mockSftp.mkdir.mockImplementation((_p: string, cb: (e: Error) => void) => cb(err));
      // The hardened mkdirRecursive verifies via stat that the path really is
      // a directory before tolerating the error.
      mockSftp.stat.mockImplementation((_p: string, cb: (e: null, s: unknown) => void) =>
        cb(null, { size: 0, mtime: 0, mode: 0o40755 }),
      );
      const stream = makeWritableStream();
      mockSftp.createWriteStream.mockReturnValueOnce(stream);
      await expect(adapter.write('/p/q/f.txt', Buffer.from('x'))).resolves.toBeUndefined();
    });

    it('propagates a genuine mkdir failure when the path is not a directory (FUNC-H-03)', async () => {
      const err = Object.assign(new Error('permission denied'), { code: '3' });
      mockSftp.mkdir.mockImplementation((_p: string, cb: (e: Error) => void) => cb(err));
      // stat also fails → the path does not exist as a directory → the error
      // must surface instead of being silently swallowed.
      mockSftp.stat.mockImplementation((_p: string, cb: (e: Error) => void) =>
        cb(new Error('ENOENT')),
      );
      await expect(adapter.write('/p/q/f.txt', Buffer.from('x'))).rejects.toThrow(
        'permission denied',
      );
    });
  });

  // ── delete() ─────────────────────────────────────────────────────────────

  describe('delete()', () => {
    beforeEach(async () => {
      await connectAdapter(adapter);
    });

    it('should unlink the file', async () => {
      mockSftp.unlink.mockImplementationOnce((_p: string, cb: (e: null) => void) => cb(null));
      await expect(adapter.delete('/file.txt')).resolves.toBeUndefined();
    });

    it('should reject on unlink error', async () => {
      mockSftp.unlink.mockImplementationOnce((_p: string, cb: (e: Error) => void) =>
        cb(new Error('Not found')),
      );
      await expect(adapter.delete('/ghost.txt')).rejects.toThrow('Not found');
    });
  });

  // ── stat() ───────────────────────────────────────────────────────────────

  describe('stat()', () => {
    beforeEach(async () => {
      await connectAdapter(adapter);
    });

    it('should return FileStat for an existing file', async () => {
      mockSftp.stat.mockImplementationOnce((_p: string, cb: (e: null, s: unknown) => void) =>
        cb(null, { size: 100, mtime: 1700000000, mode: 0o100644 }),
      );
      const result = await adapter.stat('/file.txt');
      expect(result).toMatchObject({ size: 100, isDirectory: false });
      expect(result?.mtime).toBe(1700000000 * 1000);
    });

    it('should return isDirectory=true for directories', async () => {
      mockSftp.stat.mockImplementationOnce((_p: string, cb: (e: null, s: unknown) => void) =>
        cb(null, { size: 0, mtime: 0, mode: 0o40755 }),
      );
      const result = await adapter.stat('/dir');
      expect(result?.isDirectory).toBe(true);
    });

    it('should return null when path does not exist (err)', async () => {
      mockSftp.stat.mockImplementationOnce((_p: string, cb: (e: Error) => void) =>
        cb(new Error('ENOENT')),
      );
      expect(await adapter.stat('/missing')).toBeNull();
    });
  });

  // ── mkdir() ──────────────────────────────────────────────────────────────

  describe('mkdir()', () => {
    beforeEach(async () => {
      await connectAdapter(adapter);
    });

    it('should create each path segment recursively', async () => {
      mockSftp.mkdir.mockImplementation((_p: string, cb: (e: null) => void) => cb(null));
      await expect(adapter.mkdir('/a/b/c')).resolves.toBeUndefined();
      expect(mockSftp.mkdir).toHaveBeenCalledTimes(3); // a, a/b, a/b/c
    });
  });

  // ── exists() ─────────────────────────────────────────────────────────────

  describe('exists()', () => {
    beforeEach(async () => {
      await connectAdapter(adapter);
    });

    it('should return true when stat resolves', async () => {
      mockSftp.stat.mockImplementationOnce((_p: string, cb: (e: null, s: unknown) => void) =>
        cb(null, { size: 1, mtime: 0, mode: 0o100644 }),
      );
      expect(await adapter.exists('/file.txt')).toBe(true);
    });

    it('should return false when stat returns null', async () => {
      mockSftp.stat.mockImplementationOnce((_p: string, cb: (e: Error) => void) =>
        cb(new Error('ENOENT')),
      );
      expect(await adapter.exists('/missing')).toBe(false);
    });
  });

  // ── public API surface ───────────────────────────────────────────────────

  it('should expose all FileSystemAdapter methods', () => {
    for (const method of [
      'connect',
      'disconnect',
      'list',
      'read',
      'write',
      'delete',
      'stat',
      'mkdir',
      'exists',
    ]) {
      expect(typeof (adapter as unknown as Record<string, unknown>)[method]).toBe('function');
    }
  });

  // ── formatSshFingerprint (SEC-H1) ────────────────────────────────────────

  describe('formatSshFingerprint', () => {
    it('returns the SHA256:<base64-nopad> OpenSSH format', () => {
      const buf = Buffer.from('fakekeydata');
      const fp = formatSshFingerprint(buf);
      expect(fp).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
      expect(fp).not.toContain('=');
    });

    it('produces 43 base64 chars for a SHA-256 digest', () => {
      const buf = Buffer.from('x');
      const fp = formatSshFingerprint(buf);
      // "SHA256:" (7) + 43 base64 chars
      expect(fp.length).toBe(7 + 43);
    });

    it('matches the documented SHA256: prefix exactly', () => {
      const buf = Buffer.from('anything');
      expect(formatSshFingerprint(buf).startsWith('SHA256:')).toBe(true);
    });

    it('is deterministic for the same input', () => {
      const buf = Buffer.from('deterministic');
      expect(formatSshFingerprint(buf)).toBe(formatSshFingerprint(buf));
    });

    it('produces different outputs for different inputs', () => {
      expect(formatSshFingerprint(Buffer.from('a'))).not.toBe(
        formatSshFingerprint(Buffer.from('b')),
      );
    });
  });

  // ── hostVerifier / TOFU (SEC-H1) ─────────────────────────────────────────

  describe('hostVerifier (TOFU)', () => {
    // A fake raw key buffer and the fingerprint that the adapter should compute.
    const fakeKeyBuffer = Buffer.from('fakekeydata');
    const fakeFingerprint = formatSshFingerprint(fakeKeyBuffer);

    it('rejects with HostKeyUnknownError when the host has no approved entry', async () => {
      const repo = makeKnownHostsRepo();
      const adapterWithRepo = new SftpAdapter(
        { host: 'sftp.example.com', port: 22, username: 'u', password: 'p' },
        repo,
      );

      const p = adapterWithRepo.connect();

      expect(capturedHostVerifier).toBeDefined();
      let callbackResult: boolean | undefined;
      capturedHostVerifier!(fakeKeyBuffer, (ok) => {
        callbackResult = ok;
      });
      expect(callbackResult).toBe(false);

      // ssh2 emits 'error' after callback(false)
      triggerError(new Error('Handshake failed'));

      await expect(p).rejects.toBeInstanceOf(HostKeyUnknownError);
      const err = await p.catch((e: unknown) => e as HostKeyUnknownError);
      expect(err.fingerprint).toBe(fakeFingerprint);
      expect(err.fingerprint).toMatch(/^SHA256:/);
      expect(err.host).toBe('sftp.example.com');
      expect(err.port).toBe(22);
      expect(err.code).toBe('HOST_KEY_UNKNOWN');
    });

    it('rejects with HostKeyChangedError when the fingerprint does not match', async () => {
      const repo = makeKnownHostsRepo();
      // Approve a different fingerprint than what the fake key buffer will produce.
      const differentFingerprint = 'SHA256:zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz';
      repo.approve('sftp.example.com', 22, differentFingerprint, 'ssh-rsa');

      const adapterWithRepo = new SftpAdapter(
        { host: 'sftp.example.com', port: 22, username: 'u', password: 'p' },
        repo,
      );

      const p = adapterWithRepo.connect();

      expect(capturedHostVerifier).toBeDefined();
      let callbackResult: boolean | undefined;
      capturedHostVerifier!(fakeKeyBuffer, (ok) => {
        callbackResult = ok;
      });
      expect(callbackResult).toBe(false);

      triggerError(new Error('Handshake failed'));

      await expect(p).rejects.toBeInstanceOf(HostKeyChangedError);
      const err = await p.catch((e: unknown) => e as HostKeyChangedError);
      expect(err.expectedFingerprint).toBe(differentFingerprint);
      expect(err.actualFingerprint).toBe(fakeFingerprint);
      expect(err.actualFingerprint).toMatch(/^SHA256:/);
      expect(err.code).toBe('HOST_KEY_CHANGED');
    });

    it('accepts the connection when the fingerprint matches the approved entry', async () => {
      const repo = makeKnownHostsRepo();
      // Pre-approve the fingerprint that the fake key will produce.
      repo.approve('sftp.example.com', 22, fakeFingerprint, 'ssh-ed25519');

      const adapterWithRepo = new SftpAdapter(
        { host: 'sftp.example.com', port: 22, username: 'u', password: 'p' },
        repo,
      );

      const p = adapterWithRepo.connect();

      expect(capturedHostVerifier).toBeDefined();
      let callbackResult: boolean | undefined;
      capturedHostVerifier!(fakeKeyBuffer, (ok) => {
        callbackResult = ok;
      });
      expect(callbackResult).toBe(true);

      // Complete handshake successfully
      triggerReady();
      await expect(p).resolves.toBeUndefined();
    });
  });

  // ── host key audit logging (CODE-C5) ─────────────────────────────────────

  describe('host key audit logging', () => {
    const fakeKeyBuffer = Buffer.from('fakekeydata');
    const fakeFingerprint = formatSshFingerprint(fakeKeyBuffer);

    it('logs info on successful host key verification', async () => {
      const logger = createMockLogger();
      const repo = makeKnownHostsRepo();
      repo.approve('example.com', 22, fakeFingerprint, 'ssh-ed25519');

      const adapterWithLogger = new SftpAdapter(
        { host: 'example.com', port: 22, username: 'u', password: 'p' },
        repo,
        logger,
      );

      const p = adapterWithLogger.connect();

      expect(capturedHostVerifier).toBeDefined();
      capturedHostVerifier!(fakeKeyBuffer, (_ok) => {});

      // Complete handshake successfully
      triggerReady();
      await expect(p).resolves.toBeUndefined();

      expect(logger.info).toHaveBeenCalledWith(
        'SSH host key verified',
        expect.objectContaining({
          host: 'example.com',
          port: 22,
          fingerprint: expect.stringMatching(/^SHA256:/),
        }),
      );
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('logs warn on unknown host key', async () => {
      const logger = createMockLogger();
      const repo = makeKnownHostsRepo(); // no approved entry → unknown

      const adapterWithLogger = new SftpAdapter(
        { host: 'example.com', port: 22, username: 'u', password: 'p' },
        repo,
        logger,
      );

      const p = adapterWithLogger.connect();

      expect(capturedHostVerifier).toBeDefined();
      capturedHostVerifier!(fakeKeyBuffer, (_ok) => {});

      // ssh2 emits 'error' after callback(false)
      triggerError(new Error('Handshake failed'));
      await expect(p).rejects.toBeInstanceOf(HostKeyUnknownError);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('unknown'),
        expect.objectContaining({
          host: 'example.com',
          port: 22,
          fingerprint: expect.stringMatching(/^SHA256:/),
        }),
      );
      expect(logger.info).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('logs error on host key mismatch', async () => {
      const logger = createMockLogger();
      const repo = makeKnownHostsRepo();
      // Approve a different fingerprint than what fakeKeyBuffer will produce
      const differentFingerprint = 'SHA256:zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz';
      repo.approve('example.com', 22, differentFingerprint, 'ssh-ed25519');

      const adapterWithLogger = new SftpAdapter(
        { host: 'example.com', port: 22, username: 'u', password: 'p' },
        repo,
        logger,
      );

      const p = adapterWithLogger.connect();

      expect(capturedHostVerifier).toBeDefined();
      capturedHostVerifier!(fakeKeyBuffer, (_ok) => {});

      // ssh2 emits 'error' after callback(false)
      triggerError(new Error('Handshake failed'));
      await expect(p).rejects.toBeInstanceOf(HostKeyChangedError);

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('MISMATCH'),
        expect.objectContaining({
          host: 'example.com',
          port: 22,
          expectedFingerprint: differentFingerprint,
          actualFingerprint: fakeFingerprint,
        }),
      );
      expect(logger.info).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});
