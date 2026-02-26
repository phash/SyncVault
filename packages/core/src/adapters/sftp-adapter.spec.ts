import { describe, it, expect } from 'vitest';
import { SftpAdapter } from './sftp-adapter.js';

describe('SftpAdapter', () => {
  it('should be instantiable with a password config', () => {
    const adapter = new SftpAdapter({
      host: 'localhost',
      port: 22,
      username: 'testuser',
      password: 'testpass',
    });

    expect(adapter).toBeInstanceOf(SftpAdapter);
  });

  it('should be instantiable with a private key config', () => {
    const adapter = new SftpAdapter({
      host: 'localhost',
      port: 22,
      username: 'testuser',
      privateKey: 'fake-private-key-content',
    });

    expect(adapter).toBeInstanceOf(SftpAdapter);
  });

  it('should expose connect and disconnect methods', () => {
    const adapter = new SftpAdapter({
      host: 'localhost',
      port: 22,
      username: 'testuser',
      password: 'testpass',
    });

    expect(typeof adapter.connect).toBe('function');
    expect(typeof adapter.disconnect).toBe('function');
  });

  it('should expose all FileSystemAdapter methods', () => {
    const adapter = new SftpAdapter({
      host: 'localhost',
      port: 22,
      username: 'user',
      password: 'pass',
    });

    expect(typeof adapter.list).toBe('function');
    expect(typeof adapter.read).toBe('function');
    expect(typeof adapter.write).toBe('function');
    expect(typeof adapter.delete).toBe('function');
    expect(typeof adapter.stat).toBe('function');
    expect(typeof adapter.mkdir).toBe('function');
    expect(typeof adapter.exists).toBe('function');
  });
});
