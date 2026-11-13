/**
 * #46 follow-up: `?keepUndo=true` on DELETE /jobs/:id and /workflows/:id.
 * A builder save that changes an entity's kind (APP-10) deletes the old one;
 * with this flag its undo rows are kept (without a run) and so are their
 * files in the undo trash. Anything but `true` / `1` is the ordinary delete.
 */
export function keepUndoRequested(query: unknown): boolean {
  if (query === null || typeof query !== 'object') return false;
  const value: unknown = Reflect.get(query, 'keepUndo');
  return value === 'true' || value === '1';
}
