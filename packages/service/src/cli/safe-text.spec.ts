// ---------------------------------------------------------------------------
// Security review S3: text from a database or the API (paths, names) is
// printed to an administrator's console. ESC sequences, CR and bidi overrides
// can hide or reorder what is shown — e.g. a line of a list the
// administrator confirms with "y". Every such string goes through `shown`.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { hasUnsafeChars, shown } from './safe-text.js';

describe('hasUnsafeChars', () => {
  it.each([
    ['ESC', 'C:\\a\u001b[2K'],
    ['CR', 'C:\\a\rC:\\b'],
    ['LF', 'a\nb'],
    ['NUL', 'a\u0000'],
    ['TAB', 'a\tb'],
    ['DEL', 'a\u007f'],
    ['C1 CSI', 'a\u009b2K'],
    ['NEL', 'a\u0085'],
    ['RLO', 'a\u202eexe.txt'],
    ['LRE', 'a\u202a'],
    ['PDF', 'a\u202c'],
    ['LRI', 'a\u2066'],
    ['PDI', 'a\u2069'],
    ['RLM', 'a\u200fb'],
    ['LRM', 'a\u200eb'],
    ['ALM', 'a\u061cb'],
    ['ZWSP', 'a\u200bb'],
    ['ZWJ', 'a\u200db'],
    ['BOM', '\ufeffa'],
    ['LS', 'a\u2028b'],
    ['PS', 'a\u2029b'],
    ['tag (astral Cf)', 'a\u{e0041}b'],
  ])('finds %s', (_label, text) => {
    expect(hasUnsafeChars(text)).toBe(true);
  });

  it('passes ordinary paths and names, umlauts and spaces included', () => {
    for (const text of ['C:\\Users\\Jürgen\\Documents', '\\\\nas\\backup', 'Praxis Sicherung', ''])
      expect(hasUnsafeChars(text)).toBe(false);
  });
});

describe('shown', () => {
  it('quotes the text and leaves a plain path readable', () => {
    expect(shown('C:\\Users\\Jürgen')).toBe('"C:\\Users\\Jürgen"');
  });

  it('makes every unsafe character visible instead of passing it to the terminal', () => {
    const out = shown('C:\\ok\u001b[2K\rC:\\hidden\u202e\u0085\u007f');
    expect(hasUnsafeChars(out)).toBe(false);
    expect(out).toBe('"C:\\ok\\u001b[2K\\u000dC:\\hidden\\u202e\\u0085\\u007f"');
  });

  it('escapes bidi marks, zero-width characters and line separators too', () => {
    const out = shown('a\u200f\u200b\u2028\u{e0041}b');
    expect(hasUnsafeChars(out)).toBe(false);
    expect(out).toBe('"a\\u200f\\u200b\\u2028\\u{e0041}b"');
  });

  it('escapes a quote, so a name cannot fake the end of the quoted text', () => {
    expect(shown('a" and "b')).toBe('"a\\" and \\"b"');
  });
});
