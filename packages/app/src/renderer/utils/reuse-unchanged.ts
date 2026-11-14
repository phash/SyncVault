// ---------------------------------------------------------------------------
// Keep the objects of a reload that did not change
// ---------------------------------------------------------------------------
// Review 2026-11-12 #99: every run-list reload replaced every job, workflow
// and run object, so every memoised card re-rendered and rebuilt its summary.
// An item whose content is the same as before keeps its previous object; a
// list where nothing changed keeps its previous array. Compared by content
// (JSON), not by `updatedAt`: a restored or imported row can carry an old
// timestamp with new content.
// ---------------------------------------------------------------------------

export function reuseUnchanged<T extends { id: string }>(prev: T[], next: T[]): T[] {
  const before = new Map(prev.map((item) => [item.id, item] as const));
  let allReused = prev.length === next.length;
  const merged = next.map((item, i) => {
    const old = before.get(item.id);
    if (old !== undefined && JSON.stringify(old) === JSON.stringify(item)) {
      if (prev[i] !== old) allReused = false;
      return old;
    }
    allReused = false;
    return item;
  });
  // Every item reused, in the same order: the previous array itself.
  return allReused ? prev : merged;
}
