// Hand-written validator for the report payload the app sends (schema 1).
const TOP_KEYS = new Set(['schema', 'description', 'contact', 'meta', 'items']);
const ITEM_KEYS = new Set(['id', 'title', 'text']);
const ITEM_ID_RE = /^[a-z0-9-]{1,32}$/;
const CONTACT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const LIMITS = {
  descMin: 10,
  descMax: 5000,
  contactMax: 200,
  metaFields: 30,
  metaValue: 500,
  items: 10,
  title: 100,
  text: 1024 * 1024,
};

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (error) => ({ ok: false, error });

export function validateReport(obj) {
  if (!isRecord(obj)) return fail('body must be an object');
  for (const k of Object.keys(obj)) if (!TOP_KEYS.has(k)) return fail(`unknown key ${k}`);
  if (obj.schema !== 1) return fail('schema must be 1');

  const { description, contact, meta, items } = obj;
  if (
    typeof description !== 'string' ||
    description.length < LIMITS.descMin ||
    description.length > LIMITS.descMax
  )
    return fail('description length');

  let keptContact;
  if (contact !== undefined && contact !== '') {
    if (
      typeof contact !== 'string' ||
      contact.length > LIMITS.contactMax ||
      !CONTACT_RE.test(contact)
    )
      return fail('contact');
    keptContact = contact;
  }

  if (!isRecord(meta)) return fail('meta');
  const entries = Object.entries(meta);
  if (entries.length > LIMITS.metaFields) return fail('meta has too many fields');
  for (const [, v] of entries) {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return fail('meta value');
    } else if (typeof v !== 'string' || v.length > LIMITS.metaValue) return fail('meta value');
  }

  if (!Array.isArray(items) || items.length > LIMITS.items) return fail('items');
  const seen = new Set();
  for (const it of items) {
    if (!isRecord(it)) return fail('item');
    for (const k of Object.keys(it)) if (!ITEM_KEYS.has(k)) return fail(`unknown item key ${k}`);
    if (typeof it.id !== 'string' || !ITEM_ID_RE.test(it.id)) return fail('item id');
    if (seen.has(it.id)) return fail('duplicate item id');
    seen.add(it.id);
    if (typeof it.title !== 'string' || it.title.length > LIMITS.title) return fail('item title');
    if (typeof it.text !== 'string' || it.text.length > LIMITS.text) return fail('item text');
  }

  const value = {
    schema: 1,
    description,
    ...(keptContact !== undefined ? { contact: keptContact } : {}),
    meta,
    items,
  };
  return { ok: true, value };
}
