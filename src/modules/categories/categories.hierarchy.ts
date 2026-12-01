/**
 * Pure helpers for the category hierarchy (adjacency list: every row knows only its parent). No database access here,
 * so they are easy to test. The recursive SQL lives in CategoriesService.
 */

export interface FlatCategory {
  id: string;
  parentId: string | null;
  name: string;
  displayOrder: number;
}

export type TreeNode<T extends FlatCategory> = T & {
  /** 1 for a top-level category (or for the requested root of a subtree). */
  depth: number;
  /** The children that are part of this result. */
  childCount: number;
  children: TreeNode<T>[];
};

/**
 * Total order for siblings: display order, then name, then id. The id makes it deterministic even when two siblings
 * share both display order and name (every category created before display orders existed has order 0).
 */
export const bySiblingOrder = (a: FlatCategory, b: FlatCategory): number =>
  a.displayOrder - b.displayOrder ||
  a.name.localeCompare(b.name) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Nests a flat list in one pass (linear time apart from sorting). `rootIds` are the rows the tree starts from;
 * a row is attached under its parent when that parent is in the list. Rows that cannot be reached from `rootIds`
 * (for example a loop left by a direct database edit) are left out instead of looping forever.
 */
export function buildTree<T extends FlatCategory>(
  rows: T[],
  rootIds: string[],
): TreeNode<T>[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const roots = new Set(rootIds);
  const kids = new Map<string, T[]>();
  for (const r of rows) {
    if (!r.parentId || !byId.has(r.parentId) || roots.has(r.id)) continue;
    const list = kids.get(r.parentId);
    if (list) list.push(r);
    else kids.set(r.parentId, [r]);
  }
  const seen = new Set<string>();
  const make = (row: T, depth: number): TreeNode<T> => {
    seen.add(row.id);
    const children = (kids.get(row.id) ?? [])
      .filter((c) => !seen.has(c.id))
      .sort(bySiblingOrder)
      .map((c) => make(c, depth + 1));
    return { ...row, depth, childCount: children.length, children };
  };
  return rootIds
    .map((id) => byId.get(id))
    .filter((r): r is T => r !== undefined)
    .sort(bySiblingOrder)
    .map((r) => make(r, 1));
}

/** Depth-first (parent before its children) list of every node below the given nodes, without the children arrays. */
export function flattenTree<T extends FlatCategory>(
  nodes: TreeNode<T>[],
): Omit<TreeNode<T>, 'children'>[] {
  const out: Omit<TreeNode<T>, 'children'>[] = [];
  const walk = (list: TreeNode<T>[]) => {
    for (const { children, ...rest } of list) {
      out.push(rest);
      walk(children);
    }
  };
  walk(nodes);
  return out;
}
