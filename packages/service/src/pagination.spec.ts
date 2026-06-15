// ---------------------------------------------------------------------------
// SyncVault — parsePaginationQuery unit tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { parsePaginationQuery, INVALID_PAGINATION_MESSAGE } from './pagination.js';
import { MAX_PAGE_LIMIT } from './constants.js';

describe('parsePaginationQuery', () => {
  it('uses the supplied default limit when limit is absent', () => {
    expect(parsePaginationQuery({}, 20)).toEqual({ ok: true, limit: 20, offset: 0 });
    expect(parsePaginationQuery({}, MAX_PAGE_LIMIT)).toEqual({
      ok: true,
      limit: MAX_PAGE_LIMIT,
      offset: 0,
    });
  });

  it('parses explicit numeric limit + offset', () => {
    expect(parsePaginationQuery({ limit: '10', offset: '5' }, 20)).toEqual({
      ok: true,
      limit: 10,
      offset: 5,
    });
  });

  it('clamps limit to MAX_PAGE_LIMIT', () => {
    expect(parsePaginationQuery({ limit: '99999' }, 20)).toEqual({
      ok: true,
      limit: MAX_PAGE_LIMIT,
      offset: 0,
    });
  });

  it('clamps a default limit larger than MAX_PAGE_LIMIT too', () => {
    const result = parsePaginationQuery({}, MAX_PAGE_LIMIT + 500);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.limit).toBe(MAX_PAGE_LIMIT);
  });

  it('returns ok:false for a non-numeric limit', () => {
    expect(parsePaginationQuery({ limit: 'abc' }, 20)).toEqual({ ok: false });
  });

  it('returns ok:false for a non-numeric offset', () => {
    expect(parsePaginationQuery({ offset: 'xyz' }, 20)).toEqual({ ok: false });
  });

  it('returns ok:false for a negative limit', () => {
    expect(parsePaginationQuery({ limit: '-1' }, 20)).toEqual({ ok: false });
  });

  it('returns ok:false for a negative offset', () => {
    expect(parsePaginationQuery({ offset: '-1' }, 20)).toEqual({ ok: false });
  });

  it('exposes the verbatim error message routes return on bad input', () => {
    expect(INVALID_PAGINATION_MESSAGE).toBe('Invalid pagination parameters');
  });

  it('treats limit "0" as 0 (truthy query string), offset "0" as 0', () => {
    expect(parsePaginationQuery({ limit: '0', offset: '0' }, 20)).toEqual({
      ok: true,
      limit: 0,
      offset: 0,
    });
  });
});
