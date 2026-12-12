// mrd-report-1 conformance: the client passes when, for every case of the
// pzweb vector file, sanitize(input) == expected, sanitize(expected) ==
// expected, find(input) is non-empty exactly when patient_data, and
// find(expected) is empty (pzweb docs/protocols/mrd-report-1/README.md §9).
import { describe, expect, it } from 'vitest';
import vectors from './sanitize-vectors.json';
import { findPatientData, sanitizeReportText } from './sanitize.js';

interface VectorCase {
  id: string;
  input: string;
  expected: string;
  patient_data: boolean;
}

const cases = (vectors as { cases: VectorCase[] }).cases;

describe('mrd-report-1 sanitize (vector file)', () => {
  it('is the protocol file the pzweb server tests against', () => {
    expect(vectors.protocol).toBe('mrd-report-1');
    expect(vectors.rules.length).toBeGreaterThanOrEqual(53);
    expect(cases.length).toBeGreaterThanOrEqual(259);
  });

  it.each(cases.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    expect(sanitizeReportText(c.input)).toBe(c.expected);
    expect(sanitizeReportText(c.expected)).toBe(c.expected);
    expect(findPatientData(c.input).length > 0).toBe(c.patient_data);
    expect(findPatientData(c.expected)).toEqual([]);
  });

  it('trims a long blank run in linear time', () => {
    const t = 'Name' + '\t'.repeat(200_000) + 'x';
    const t0 = Date.now();
    expect(sanitizeReportText(t)).toBe('Name<patient>');
    expect(Date.now() - t0).toBeLessThan(20_000);
  });
});
