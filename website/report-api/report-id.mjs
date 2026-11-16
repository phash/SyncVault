import { randomBytes } from 'node:crypto';

// Crockford base32 (no I, L, O, U).
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function newReportId(date = new Date()) {
  const day = date.toISOString().slice(0, 10).replaceAll('-', '');
  const bytes = randomBytes(6);
  let suffix = '';
  for (const b of bytes) suffix += ALPHABET[b & 31];
  return `SV-${day}-${suffix}`;
}
