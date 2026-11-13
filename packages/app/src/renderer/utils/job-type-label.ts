// ---------------------------------------------------------------------------
// The locale key of a job's type label ("Abgleichen", "Kopieren" …) — one
// mapping for the card and the Jobs page's "Typ" sort (Review 2026-11-12 #132).
// ---------------------------------------------------------------------------

const TYPE_LABEL_KEY: Readonly<Record<string, string>> = {
  'sync-one': 'jobs.syncOne',
  'sync-two': 'jobs.syncTwo',
};

export function jobTypeLabelKey(type: string): string {
  return TYPE_LABEL_KEY[type] ?? `jobs.${type}`;
}
