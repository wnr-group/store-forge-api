import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { invalid } from '../../common/app.exception.js';
import { rowsOf, type DbTx } from '../../database/database.service.js';
import {
  categories,
  productCategories,
  products,
} from '../../database/schema/index.js';
import {
  choosePrimary,
  diffAssignments,
  type ExistingAssignment,
} from './product-categories.rules.js';

/**
 * Database steps for product-category assignments. Every function takes the caller's transaction, so the assignments and
 * the product's primary category (`products.category_id`) always change together or not at all. The deferrable foreign key
 * `products_primary_category_fk` (migration 0076) checks the result at COMMIT.
 */

export interface ProductState {
  id: string;
  /** products.category_id as it is stored right now. */
  primary: string | null;
  rows: ExistingAssignment[];
}

/**
 * Locks the products (in id order, so two callers can never deadlock) and reads their assignments. `FOR NO KEY UPDATE`:
 * two assignment changes of the same product wait for each other, but inserting variants or images (which only take a
 * shared key lock) is not blocked. Products of other organizations are simply not found.
 * Pass `lock: false` for reads: a row lock needs the right to update the row, which a read-only member does not have.
 */
export async function loadStates(
  tx: DbTx,
  tenantId: string,
  productIds: string[],
  opts: { lock?: boolean } = {},
): Promise<Map<string, ProductState>> {
  const ids = [...new Set(productIds)];
  const states = new Map<string, ProductState>();
  if (ids.length === 0) return states;
  const query = tx
    .select({ id: products.id, primary: products.categoryId })
    .from(products)
    .where(and(eq(products.tenantId, tenantId), inArray(products.id, ids)))
    .orderBy(asc(products.id));
  const prods = await (opts.lock === false
    ? query
    : query.for('no key update'));
  for (const p of prods)
    states.set(p.id, { id: p.id, primary: p.primary, rows: [] });
  if (prods.length === 0) return states;
  const rows = await tx
    .select({
      productId: productCategories.productId,
      categoryId: productCategories.categoryId,
      createdAt: productCategories.createdAt,
    })
    .from(productCategories)
    .where(
      and(
        eq(productCategories.tenantId, tenantId),
        inArray(
          productCategories.productId,
          prods.map((p) => p.id),
        ),
      ),
    );
  for (const r of rows)
    states
      .get(r.productId)
      ?.rows.push({ categoryId: r.categoryId, createdAt: r.createdAt });
  return states;
}

/** Every id must be a category of this organization. */
export async function assertCategoriesExist(
  tx: DbTx,
  tenantId: string,
  ids: string[],
) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const found = await tx
    .select({ id: categories.id })
    .from(categories)
    .where(
      and(eq(categories.tenantId, tenantId), inArray(categories.id, unique)),
    );
  if (found.length !== unique.length)
    throw invalid(
      'One or more of the selected categories no longer exist.',
      { categoryIds: 'Choose categories from your store' },
      'CATEGORY_NOT_FOUND',
    );
}

export interface ApplyResult {
  added: number;
  removed: number;
  primary: string | null;
}

/**
 * Makes the assignments of one product exactly `final` and keeps the primary category valid: it is changed only when it
 * is no longer assigned or `requested` asks for another one (see `choosePrimary`).
 * `currentPrimary` is what the decision starts from; it differs from the stored value only on the legacy path, where the
 * caller has already written the new `category_id`.
 */
export async function applyAssignments(
  tx: DbTx,
  tenantId: string,
  state: ProductState,
  final: string[],
  opts: {
    requested?: string | null;
    requestOrder?: string[];
    currentPrimary?: string | null;
  } = {},
): Promise<ApplyResult> {
  const { toAdd, toRemove } = diffAssignments(
    state.rows.map((r) => r.categoryId),
    final,
  );
  if (toRemove.length)
    await tx
      .delete(productCategories)
      .where(
        and(
          eq(productCategories.tenantId, tenantId),
          eq(productCategories.productId, state.id),
          inArray(productCategories.categoryId, toRemove),
        ),
      );
  if (toAdd.length)
    await tx
      .insert(productCategories)
      .values(
        toAdd.map((categoryId) => ({
          tenantId,
          productId: state.id,
          categoryId,
        })),
      )
      .onConflictDoNothing();
  const primary = choosePrimary({
    finalIds: final,
    current:
      opts.currentPrimary !== undefined ? opts.currentPrimary : state.primary,
    requested: opts.requested,
    requestOrder: opts.requestOrder ?? [],
    existing: state.rows,
  });
  if (primary !== state.primary)
    await tx
      .update(products)
      .set({ categoryId: primary })
      .where(and(eq(products.id, state.id), eq(products.tenantId, tenantId)));
  return { added: toAdd.length, removed: toRemove.length, primary };
}

/**
 * The legacy single-category field of POST/PATCH /products (`categoryId`) means "the product's primary category". Call it
 * in the same transaction as the product write when the field changed. The new category is assigned and becomes primary and
 * it replaces the previous primary assignment; other assignments stay. `null` removes the primary assignment and another
 * assigned category (the oldest) becomes primary, if there is one.
 */
export async function syncLegacyPrimary(
  tx: DbTx,
  tenantId: string,
  productId: string,
  previous: string | null,
  next: string | null,
): Promise<void> {
  if (previous === next) return;
  const state = (await loadStates(tx, tenantId, [productId])).get(productId);
  if (!state) return;
  const without = state.rows
    .map((r) => r.categoryId)
    .filter((id) => id !== previous);
  const final = next && !without.includes(next) ? [...without, next] : without;
  await applyAssignments(tx, tenantId, state, final, {
    requested: next,
    currentPrimary: previous,
  });
}

/** A new product's primary category is also an assignment. */
export async function assignPrimaryOfNewProduct(
  tx: DbTx,
  tenantId: string,
  productId: string,
  categoryId: string | null,
): Promise<void> {
  if (!categoryId) return;
  await tx
    .insert(productCategories)
    .values({ tenantId, productId, categoryId })
    .onConflictDoNothing();
}

/** Copies the assignments of a product to its copy (`ensure` is the primary category, in case it has no row yet). */
export async function copyAssignments(
  tx: DbTx,
  tenantId: string,
  fromProductId: string,
  toProductId: string,
  ensure: string | null,
): Promise<void> {
  const rows = await tx
    .select({ categoryId: productCategories.categoryId })
    .from(productCategories)
    .where(
      and(
        eq(productCategories.tenantId, tenantId),
        eq(productCategories.productId, fromProductId),
      ),
    );
  const ids = new Set(rows.map((r) => r.categoryId));
  if (ensure) ids.add(ensure);
  if (ids.size === 0) return;
  await tx
    .insert(productCategories)
    .values(
      [...ids].map((categoryId) => ({
        tenantId,
        productId: toProductId,
        categoryId,
      })),
    )
    .onConflictDoNothing();
}

export interface AssignedCategory {
  id: string;
  name: string;
  slug: string;
  isActive: boolean;
  isPrimary: boolean;
  path: { id: string; name: string; slug: string }[];
  pathLabel: string;
}

/**
 * The categories assigned to a product, each with its complete path (top-level category first, the category itself last),
 * found with one recursive query. The primary category comes first, then the others by path.
 */
export async function listAssigned(
  tx: DbTx,
  tenantId: string,
  productId: string,
  primary: string | null,
): Promise<AssignedCategory[]> {
  const rows = rowsOf<{
    leafId: string;
    id: string;
    name: string;
    slug: string;
    isActive: boolean;
  }>(
    await tx.execute(sql`
      with recursive up as (
        select pc.category_id as leaf_id, c.id, c.parent_id, c.name, c.slug, c.is_active,
               0 as steps, array[c.id] as path
        from public.product_categories pc
        join public.categories c on c.id = pc.category_id and c.tenant_id = pc.tenant_id
        where pc.tenant_id = ${tenantId} and pc.product_id = ${productId}
        union all
        select u.leaf_id, p.id, p.parent_id, p.name, p.slug, p.is_active, u.steps + 1, u.path || p.id
        from up u
        join public.categories p on p.id = u.parent_id and p.tenant_id = ${tenantId}
        where not p.id = any (u.path)
      )
      select leaf_id as "leafId", id, name, slug, is_active as "isActive"
      from up
      order by leaf_id, steps desc
    `),
  );
  const byLeaf = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = byLeaf.get(r.leafId);
    if (list) list.push(r);
    else byLeaf.set(r.leafId, [r]);
  }
  const out: AssignedCategory[] = [];
  for (const [leafId, chain] of byLeaf) {
    const self = chain[chain.length - 1];
    out.push({
      id: leafId,
      name: self.name,
      slug: self.slug,
      isActive: self.isActive,
      isPrimary: leafId === primary,
      path: chain.map((c) => ({ id: c.id, name: c.name, slug: c.slug })),
      pathLabel: chain.map((c) => c.name).join(' › '),
    });
  }
  return out.sort(
    (a, b) =>
      Number(b.isPrimary) - Number(a.isPrimary) ||
      a.pathLabel.localeCompare(b.pathLabel) ||
      (a.id < b.id ? -1 : 1),
  );
}
