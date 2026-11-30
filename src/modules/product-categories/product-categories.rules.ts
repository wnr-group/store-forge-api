/**
 * Pure rules for product-category assignments (no database access, so they are easy to test).
 *
 * `product_categories` holds the assignments; `products.category_id` is the PRIMARY category and must always be one of them
 * (or null when there are none).
 */

/** An existing assignment, with when it was made. */
export interface ExistingAssignment {
  categoryId: string;
  createdAt: Date;
}

/**
 * Which category is the primary one after a change.
 *  1. No assignments left: none.
 *  2. The one asked for (it must be assigned; the caller checks that and answers 400 otherwise).
 *  3. The current primary, if it is still assigned.
 *  4. The first of `requestOrder` that is assigned (so "add A, B, C to a product that has none" picks A).
 *  5. The oldest remaining assignment (by creation time, then category id, so the result is always the same).
 */
export function choosePrimary(opts: {
  finalIds: string[];
  current: string | null;
  requested?: string | null;
  requestOrder?: string[];
  existing?: ExistingAssignment[];
}): string | null {
  const final = new Set(opts.finalIds);
  if (final.size === 0) return null;
  if (opts.requested && final.has(opts.requested)) return opts.requested;
  if (opts.current && final.has(opts.current)) return opts.current;
  const first = (opts.requestOrder ?? []).find((id) => final.has(id));
  if (first) return first;
  const age = new Map(
    (opts.existing ?? []).map((a) => [a.categoryId, a.createdAt.getTime()]),
  );
  return (
    [...final].sort((a, b) => {
      const ta = age.get(a) ?? Number.MAX_SAFE_INTEGER;
      const tb = age.get(b) ?? Number.MAX_SAFE_INTEGER;
      return ta - tb || (a < b ? -1 : a > b ? 1 : 0);
    })[0] ?? null
  );
}

/** What has to be inserted and deleted to turn `current` into `final`. Order of `toAdd` follows `final`. */
export function diffAssignments(
  current: string[],
  final: string[],
): { toAdd: string[]; toRemove: string[] } {
  const have = new Set(current);
  const want = new Set(final);
  return {
    toAdd: [...want].filter((id) => !have.has(id)),
    toRemove: [...have].filter((id) => !want.has(id)),
  };
}

/** The final set for each way of changing assignments. Duplicates are dropped; order is kept. */
export function finalSet(
  mode: 'add' | 'replace' | 'remove',
  current: string[],
  requested: string[],
): string[] {
  const unique = [...new Set(requested)];
  if (mode === 'replace') return unique;
  if (mode === 'add') return [...new Set([...current, ...unique])];
  const drop = new Set(unique);
  return current.filter((id) => !drop.has(id));
}
