import { describe, it, expect } from 'vitest';
import { FtpAdapter } from './ftp-adapter.js';

describe('FtpAdapter', () => {
  it('should be instantiable with a config object', () => {
    const adapter = new FtpAdapter({
      host: 'localhost',
      port: 21,
      user: 'testuser',
      password: 'testpass',
      secure: false,
    });

    expect(adapter).toBeInstanceOf(FtpAdapter);
  });

  it('should expose connect and disconnect methods', () => {
    const adapter = new FtpAdapter({
      host: 'localhost',
      port: 21,
      user: 'testuser',
      password: 'testpass',
      secure: true,
    });

    expect(typeof adapter.connect).toBe('function');
    expect(typeof adapter.disconnect).toBe('function');
  });

  it('should expose all FileSystemAdapter methods', () => {
    const adapter = new FtpAdapter({
      host: 'localhost',
      port: 21,
      user: 'user',
      password: 'pass',
      secure: false,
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
