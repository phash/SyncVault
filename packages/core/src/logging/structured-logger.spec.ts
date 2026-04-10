// ---------------------------------------------------------------------------
// SyncVault — structured-logger unit tests (CODE-C2)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createConsoleLogger, type StructuredLogger } from './structured-logger.js';

describe('createConsoleLogger', () => {
  const infoSpy = vi.spyOn(console, 'info');
  const warnSpy = vi.spyOn(console, 'warn');
  const errorSpy = vi.spyOn(console, 'error');

  beforeEach(() => {
    infoSpy.mockImplementation(() => undefined);
    warnSpy.mockImplementation(() => undefined);
    errorSpy.mockImplementation(() => undefined);
  });

  afterEach(() => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
  });

  it('returns an object conforming to the StructuredLogger shape', () => {
    const logger: StructuredLogger = createConsoleLogger('test');
    expect(typeof logger.info).toBe('function');
    expect(typeof logger.warn).toBe('function');
    expect(typeof logger.error).toBe('function');
  });

  it('prefixes info messages with [prefix]', () => {
    const logger = createConsoleLogger('my-module');
    logger.info('hello');
    expect(infoSpy).toHaveBeenCalledWith('[my-module] hello');
  });

  it('prefixes warn messages with [prefix]', () => {
    const logger = createConsoleLogger('my-module');
    logger.warn('something odd');
    expect(warnSpy).toHaveBeenCalledWith('[my-module] something odd');
  });

  it('prefixes error messages with [prefix]', () => {
    const logger = createConsoleLogger('my-module');
    logger.error('kaboom');
    expect(errorSpy).toHaveBeenCalledWith('[my-module] kaboom');
  });

  it('passes meta object through as a second argument when provided', () => {
    const logger = createConsoleLogger('mod');
    logger.warn('context', { foo: 1, bar: 'baz' });
    expect(warnSpy).toHaveBeenCalledWith('[mod] context', { foo: 1, bar: 'baz' });
  });

  it('omits the second argument when meta is undefined', () => {
    const logger = createConsoleLogger('mod');
    logger.info('no-meta');
    expect(infoSpy).toHaveBeenCalledWith('[mod] no-meta');
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy.mock.calls[0]!.length).toBe(1);
  });

  it('does not mutate the prefix between calls', () => {
    const a = createConsoleLogger('alpha');
    const b = createConsoleLogger('beta');
    a.info('one');
    b.info('two');
    expect(infoSpy).toHaveBeenNthCalledWith(1, '[alpha] one');
    expect(infoSpy).toHaveBeenNthCalledWith(2, '[beta] two');
  });
});
