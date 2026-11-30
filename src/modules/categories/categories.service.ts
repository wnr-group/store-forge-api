import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  eq,
  gte,
  ilike,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { AppException, invalid, notFound } from '../../common/app.exception.js';
import { mapErrors } from '../../common/db-errors.js';
import { likeTerm } from '../../common/dto/pagination-query.dto.js';
import type {
  AuthUser,
  OrgContext,
} from '../../common/interfaces/request-context.js';
import { slugify } from '../../common/utils/slug.js';
import {
  DatabaseService,
  rowsOf,
  type DbTx,
} from '../../database/database.service.js';
import { categories } from '../../database/schema/index.js';
import { categoryFolder } from '../storage/storage-paths.js';
import { StorageReferencesService } from '../storage/storage-references.service.js';
import type {
  CategoryAncestorDto,
  CategoryAncestorsQueryDto,
  CategoryDescendantsQueryDto,
  CategoryDependenciesDto,
  CategoryDto,
  CategoryNodeDto,
  CategoryTreeNodeDto,
  CategoryTreeQueryDto,
  CreateCategoryDto,
  DeleteCategoryQueryDto,
  DeleteCategoryResultDto,
  ListCategoriesQueryDto,
  MoveCategoryDto,
  UpdateCategoryDto,
} from './categories.dto.js';
import { buildTree, flattenTree } from './categories.hierarchy.js';

const padSlug = (s: string) => (s.length >= 2 ? s : `${s}-item`);

const notFoundError = () =>
  notFound('That category no longer exists.', 'CATEGORY_NOT_FOUND');

const cycleError = (message: string) =>
  invalid(message, { parentId: 'Choose a different parent' }, 'CATEGORY_CYCLE');

/** One row of a hierarchy query, before it is nested. */
type HierarchyRow = Omit<CategoryNodeDto, 'depth' | 'childCount'>;

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

@Injectable()
export class CategoriesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly references: StorageReferencesService,
  ) {}

  /**
   * One category with its derived columns. `productCount` counts the products assigned to the category
   * (`product_categories`, the source of truth; a product's main category is always one of its assignments).
   */
  private selectWithCounts(tx: DbTx) {
    return tx
      .select({
        category: categories,
        productCount: sql<number>`(select count(*)::int from "product_categories" pc where pc.category_id = "categories"."id" and pc.tenant_id = "categories"."tenant_id")`,
        childCount: sql<number>`(select count(*)::int from "categories" c where c.parent_id = "categories"."id" and c.tenant_id = "categories"."tenant_id")`,
        parentName: sql<
          string | null
        >`(select pc.name from "categories" pc where pc.id = "categories"."parent_id" and pc.tenant_id = "categories"."tenant_id")`,
      })
      .from(categories);
  }

  private toDto(row: {
    category: typeof categories.$inferSelect;
    productCount: number;
    childCount: number;
    parentName: string | null;
  }): CategoryDto {
    return {
      ...row.category,
      productCount: row.productCount,
      childCount: row.childCount,
      parentName: row.parentName,
    };
  }

  /** The categories of the organization (optionally filtered), by display order and then name. */
  async list(
    ctx: OrgContext,
    q: ListCategoriesQueryDto = {},
  ): Promise<CategoryDto[]> {
    const where: (SQL | undefined)[] = [eq(categories.tenantId, ctx.tenantId)];
    if (q.search) {
      const term = likeTerm(q.search);
      where.push(
        or(ilike(categories.name, term), ilike(categories.slug, term)),
      );
    }
    if (q.isActive !== undefined)
      where.push(eq(categories.isActive, q.isActive === 'true'));
    if (q.parentId === 'root') where.push(isNull(categories.parentId));
    else if (q.parentId) where.push(eq(categories.parentId, q.parentId));
    return this.db.withUser(ctx.userId, async (tx) => {
      const rows = await this.selectWithCounts(tx)
        .where(and(...where))
        .orderBy(
          asc(categories.displayOrder),
          asc(categories.name),
          asc(categories.id),
        );
      return rows.map((r) => this.toDto(r));
    });
  }

  async get(ctx: OrgContext, id: string): Promise<CategoryDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const [row] = await this.selectWithCounts(tx).where(
        and(eq(categories.id, id), eq(categories.tenantId, ctx.tenantId)),
      );
      if (!row) throw notFoundError();
      return this.toDto(row);
    });
  }

  /**
   * Serialises every change of `parent_id` of one organization (create under a parent, edit with a new parent, move).
   * A transaction-level advisory lock, released at commit or rollback. It must be taken BEFORE the cycle check and
   * held until the update is committed: two admins moving A under B and B under A at the same moment would otherwise
   * each pass the check against committed data and together create a loop.
   *
   * Lock order: this lock first, then the slug lock of `uniqueSlug`; no path takes them the other way round.
   *
   * Limitation: this protects only changes made through this service. Direct database writes (an SQL console, a seed
   * script) bypass it and the cycle check. A database-level cycle trigger could be added later as defence in depth.
   */
  private async lockHierarchy(tx: DbTx, tenantId: string) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${'category-tree:' + tenantId}, 0))`,
    );
  }

  /**
   * Checks that `parentId` is a valid new parent for category `id`: it exists in the organization and is neither the
   * category itself nor anything below it (that would make the category its own ancestor). The subtree is found with a
   * recursive query, so there is no limit on the depth. Call it while holding `lockHierarchy`.
   */
  private async assertParentAllowed(
    tx: DbTx,
    tenantId: string,
    id: string,
    parentId: string | null | undefined,
  ) {
    if (!parentId) return;
    if (parentId === id)
      throw cycleError('A category cannot be moved under itself.');
    const [parent] = await tx
      .select({ id: categories.id })
      .from(categories)
      .where(
        and(eq(categories.id, parentId), eq(categories.tenantId, tenantId)),
      );
    if (!parent)
      throw invalid(
        'The parent category no longer exists.',
        { parentId: 'Choose a different parent' },
        'PARENT_NOT_FOUND',
      );
    const inside = await this.isInSubtree(tx, tenantId, id, parentId);
    if (inside)
      throw cycleError(
        'A category cannot be moved under one of its own subcategories.',
      );
  }

  /** Is `candidateId` the category `rootId` or anything below it (any depth)? Loop-safe. */
  private async isInSubtree(
    tx: DbTx,
    tenantId: string,
    rootId: string,
    candidateId: string,
  ): Promise<boolean> {
    return (
      rowsOf(
        await tx.execute(sql`
        with recursive sub as (
          select c.id, array[c.id] as path
          from public.categories c
          where c.tenant_id = ${tenantId} and c.id = ${rootId}
          union all
          select c.id, s.path || c.id
          from public.categories c
          join sub s on c.parent_id = s.id
          where c.tenant_id = ${tenantId} and not c.id = any (s.path)
        )
        select 1 as hit from sub where id = ${candidateId} limit 1
      `),
      ).length > 0
    );
  }

  private siblingsOf(tenantId: string, parentId: string | null) {
    return and(
      eq(categories.tenantId, tenantId),
      parentId === null
        ? isNull(categories.parentId)
        : eq(categories.parentId, parentId),
    );
  }

  /** The display order that puts a category last among the children of `parentId` (0 when there are none). */
  private async nextOrder(
    tx: DbTx,
    tenantId: string,
    id: string,
    parentId: string | null,
  ): Promise<number> {
    const [row] = await tx
      .select({
        next: sql<number>`coalesce(max(${categories.displayOrder}) + 1, 0)::int`,
      })
      .from(categories)
      .where(and(this.siblingsOf(tenantId, parentId), ne(categories.id, id)));
    return Number(row?.next ?? 0);
  }

  /** Frees the position `at` among the children of `parentId` by moving the siblings at or after it down by one. */
  private async makeRoom(
    tx: DbTx,
    tenantId: string,
    id: string,
    parentId: string | null,
    at: number,
  ) {
    await tx
      .update(categories)
      .set({ displayOrder: sql`${categories.displayOrder} + 1` })
      .where(
        and(
          this.siblingsOf(tenantId, parentId),
          ne(categories.id, id),
          gte(categories.displayOrder, at),
        ),
      );
  }

  private async requireCategory(tx: DbTx, tenantId: string, id: string) {
    const [row] = await tx
      .select({ id: categories.id, parentId: categories.parentId })
      .from(categories)
      .where(and(eq(categories.id, id), eq(categories.tenantId, tenantId)));
    if (!row) throw notFoundError();
    return row;
  }

  /**
   * The category `rootId` (or every top-level category) and everything below it, with a recursive query. Loop-safe
   * (a row already on the path is never visited again). With `activeOnly` the walk does not enter an inactive
   * category, so an inactive category hides its whole branch.
   */
  private async hierarchyRows(
    tx: DbTx,
    tenantId: string,
    opts: { rootId?: string; activeOnly: boolean },
  ): Promise<HierarchyRow[]> {
    const anchor = opts.rootId
      ? sql`c.id = ${opts.rootId}`
      : sql`c.parent_id is null`;
    const active = opts.activeOnly ? sql`and c.is_active` : sql``;
    return rowsOf<HierarchyRow>(
      await tx.execute(sql`
        with recursive sub as (
          select c.id, array[c.id] as path
          from public.categories c
          where c.tenant_id = ${tenantId} and ${anchor} ${active}
          union all
          select c.id, s.path || c.id
          from public.categories c
          join sub s on c.parent_id = s.id
          where c.tenant_id = ${tenantId} and not c.id = any (s.path) ${active}
        )
        select c.id, c.parent_id as "parentId", c.name, c.slug, c.description,
               c.image_path as "imagePath", c.display_order as "displayOrder", c.is_active as "isActive",
               (select count(*)::int from public.product_categories pc
                 where pc.category_id = c.id and pc.tenant_id = c.tenant_id) as "productCount"
        from sub s
        join public.categories c on c.id = s.id
      `),
    );
  }

  /** The whole category tree (or the subtree of `rootId`), nested, siblings by display order and then name. */
  async tree(
    ctx: OrgContext,
    q: CategoryTreeQueryDto = {},
  ): Promise<CategoryTreeNodeDto[]> {
    return this.db.withUser(ctx.userId, async (tx) => {
      if (q.rootId) await this.requireCategory(tx, ctx.tenantId, q.rootId);
      const rows = await this.hierarchyRows(tx, ctx.tenantId, {
        rootId: q.rootId,
        activeOnly: q.isActive === 'true',
      });
      const rootIds = q.rootId
        ? [q.rootId]
        : rows.filter((r) => r.parentId === null).map((r) => r.id);
      return buildTree(rows, rootIds);
    });
  }

  /** Every category below `id` (not `id` itself), parents before their children. `depth` 1 = a direct child. */
  async descendants(
    ctx: OrgContext,
    id: string,
    q: CategoryDescendantsQueryDto = {},
  ): Promise<CategoryNodeDto[]> {
    return this.db.withUser(ctx.userId, async (tx) => {
      await this.requireCategory(tx, ctx.tenantId, id);
      const rows = await this.hierarchyRows(tx, ctx.tenantId, {
        rootId: id,
        activeOnly: q.isActive === 'true',
      });
      const [root] = buildTree(rows, [id]);
      return flattenTree(root?.children ?? []).map((n) => ({
        ...n,
        depth: n.depth - 1,
      }));
    });
  }

  /** The path from the top-level category down to `id`'s parent (root first); with `includeSelf` it ends with `id`. */
  async ancestors(
    ctx: OrgContext,
    id: string,
    q: CategoryAncestorsQueryDto = {},
  ): Promise<CategoryAncestorDto[]> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const rows = rowsOf<{ id: string; name: string; slug: string }>(
        await tx.execute(sql`
          with recursive up as (
            select c.id, c.parent_id, c.name, c.slug, 0 as steps, array[c.id] as path
            from public.categories c
            where c.tenant_id = ${ctx.tenantId} and c.id = ${id}
            union all
            select p.id, p.parent_id, p.name, p.slug, u.steps + 1, u.path || p.id
            from public.categories p
            join up u on p.id = u.parent_id
            where p.tenant_id = ${ctx.tenantId} and not p.id = any (u.path)
          )
          select id, name, slug from up order by steps desc
        `),
      );
      if (rows.length === 0) throw notFoundError();
      const path = q.includeSelf === 'true' ? rows : rows.slice(0, -1);
      return path.map((r, i) => ({
        id: r.id,
        name: r.name,
        slug: r.slug,
        depth: i + 1,
      }));
    });
  }

  /**
   * Moves a category (with everything below it) under another parent, or to the top level. Only this row's
   * `parent_id` (and display order) changes; its children keep pointing at it, so the whole branch moves along.
   * Without `displayOrder` it goes last among its new siblings; with one, siblings at or after that position make
   * room, so it never ties with a sibling.
   */
  async move(
    ctx: OrgContext,
    id: string,
    dto: MoveCategoryDto,
  ): Promise<CategoryDto> {
    await this.db.withUser(ctx.userId, (tx) =>
      mapErrors(async () => {
        await this.lockHierarchy(tx, ctx.tenantId);
        await this.requireCategory(tx, ctx.tenantId, id);
        await this.assertParentAllowed(tx, ctx.tenantId, id, dto.parentId);
        let displayOrder: number;
        if (dto.displayOrder != null) {
          displayOrder = dto.displayOrder;
          await this.makeRoom(tx, ctx.tenantId, id, dto.parentId, displayOrder);
        } else
          displayOrder = await this.nextOrder(
            tx,
            ctx.tenantId,
            id,
            dto.parentId,
          );
        await tx
          .update(categories)
          .set({ parentId: dto.parentId, displayOrder })
          .where(
            and(eq(categories.id, id), eq(categories.tenantId, ctx.tenantId)),
          );
      }),
    );
    return this.get(ctx, id);
  }

  /**
   * A free slug made from the name: `android`, then `android-2`, `android-3`, ... Slugs are unique per organization,
   * so the same name under different parents needs different slugs. All automatic slugs of one organization are
   * generated one at a time (a transaction-level advisory lock), so two requests at once cannot pick the same one;
   * the unique key `(tenant_id, slug)` stays the final guard.
   */
  private async uniqueSlug(
    tx: DbTx,
    tenantId: string,
    name: string,
  ): Promise<string> {
    const base = padSlug(slugify(name) || 'category');
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${'category-slug:' + tenantId}, 0))`,
    );
    const rows = await tx
      .select({ slug: categories.slug })
      .from(categories)
      .where(
        and(
          eq(categories.tenantId, tenantId),
          or(eq(categories.slug, base), ilike(categories.slug, `${base}-%`)),
        ),
      );
    const used = new Set(rows.map((r) => r.slug));
    if (!used.has(base)) return base;
    for (let n = 2; n < 10000; n++)
      if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
    return `${base}-${Date.now()}`;
  }

  async create(
    ctx: OrgContext,
    user: AuthUser,
    dto: CreateCategoryDto,
  ): Promise<CategoryDto> {
    const id = dto.id ?? crypto.randomUUID();
    await this.db.withUser(ctx.userId, (tx) =>
      mapErrors(async () => {
        if (dto.parentId) await this.lockHierarchy(tx, ctx.tenantId);
        await this.assertParentAllowed(tx, ctx.tenantId, id, dto.parentId);
        // Lock the path, THEN check the object exists (see StorageReferencesService).
        const [image] = dto.imagePath
          ? await this.references.verifyObjectsUnderLock(
              tx,
              user.token,
              categoryFolder(ctx.tenantId, id),
              [dto.imagePath],
            )
          : [];
        await tx.insert(categories).values({
          id,
          tenantId: ctx.tenantId,
          name: dto.name,
          slug: dto.slug ?? (await this.uniqueSlug(tx, ctx.tenantId, dto.name)),
          description: dto.description ?? null,
          parentId: dto.parentId ?? null,
          displayOrder: dto.displayOrder ?? 0,
          isActive: dto.isActive ?? true,
          imagePath: image?.path ?? null,
        });
      }),
    );
    return this.get(ctx, id);
  }

  async update(
    ctx: OrgContext,
    user: AuthUser,
    id: string,
    dto: UpdateCategoryDto,
  ): Promise<CategoryDto> {
    const folder = categoryFolder(ctx.tenantId, id);
    const saved = await this.db.withUser(ctx.userId, (tx) =>
      mapErrors(async () => {
        if (dto.parentId !== undefined)
          await this.lockHierarchy(tx, ctx.tenantId);
        const [current] = await tx
          .select({ imagePath: categories.imagePath })
          .from(categories)
          .where(
            and(eq(categories.id, id), eq(categories.tenantId, ctx.tenantId)),
          );
        if (!current) throw notFoundError();

        if (dto.parentId !== undefined)
          await this.assertParentAllowed(tx, ctx.tenantId, id, dto.parentId);

        let imagePath = current.imagePath;
        if (dto.imagePath !== undefined) {
          if (!dto.imagePath) imagePath = null;
          else if (dto.imagePath === current.imagePath)
            imagePath = current.imagePath;
          else
            imagePath = (
              await this.references.verifyObjectsUnderLock(
                tx,
                user.token,
                folder,
                [dto.imagePath],
              )
            )[0].path;
        }

        const changes = {
          ...(dto.imagePath !== undefined && { imagePath }),
          ...(dto.name !== undefined && { name: dto.name }),
          ...(dto.slug !== undefined && { slug: dto.slug }),
          ...(dto.description !== undefined && {
            description: dto.description,
          }),
          ...(dto.parentId !== undefined && { parentId: dto.parentId }),
          // null (allowed by the optional validators) means "not provided" for these two non-nullable columns
          ...(dto.displayOrder != null && { displayOrder: dto.displayOrder }),
          ...(dto.isActive != null && { isActive: dto.isActive }),
        };
        if (Object.keys(changes).length > 0)
          await tx
            .update(categories)
            .set(changes)
            .where(
              and(eq(categories.id, id), eq(categories.tenantId, ctx.tenantId)),
            );
        return { previous: current.imagePath, current: imagePath };
      }),
    );
    if (saved.previous && saved.previous !== saved.current)
      await this.references.removeUnreferencedObjects(user, ctx.tenantId, [
        saved.previous,
      ]);
    return this.get(ctx, id);
  }

  /** What depends on the category: its subcategories, its products, and how many products would end up with no category. */
  private async readDependencies(tx: DbTx, tenantId: string, id: string) {
    const [row] = rowsOf<{
      children: number;
      products: number;
      orphaned: number;
    }>(
      await tx.execute(sql`
        with affected as (
          select p.id from public.products p
          where p.tenant_id = ${tenantId}
            and (p.category_id = ${id}
                 or exists (select 1 from public.product_categories pc
                            where pc.product_id = p.id and pc.tenant_id = p.tenant_id and pc.category_id = ${id}))
        )
        select
          (select count(*)::int from public.categories c
            where c.parent_id = ${id} and c.tenant_id = ${tenantId}) as children,
          (select count(*)::int from affected) as products,
          (select count(*)::int from affected a
            where not exists (select 1 from public.product_categories o
                              where o.product_id = a.id and o.tenant_id = ${tenantId} and o.category_id <> ${id})) as orphaned
      `),
    );
    return {
      children: Number(row?.children ?? 0),
      products: Number(row?.products ?? 0),
      orphaned: Number(row?.orphaned ?? 0),
    };
  }

  /** The numbers the delete dialog shows before anything happens. Read-only. */
  async dependencies(
    ctx: OrgContext,
    id: string,
  ): Promise<CategoryDependenciesDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      await this.requireCategory(tx, ctx.tenantId, id);
      const d = await this.readDependencies(tx, ctx.tenantId, id);
      return {
        childCount: d.children,
        productCount: d.products,
        uncategorisedIfRemoved: d.orphaned,
      };
    });
  }

  /**
   * Deletes a category. Nothing is ever deleted except the category itself, and nothing is decided for the caller:
   *  - an empty category is deleted;
   *  - with subcategories, `childrenTo` (`root` or a category id) says where they go; with products, `productsTo` (`none`
   *    or a category id) says whether they are only taken out of this category or moved to another one;
   *  - a choice that is needed and missing answers 409 with the counts, and nothing changes.
   *
   * Everything happens in ONE transaction: the hierarchy lock and the category row lock, the checks, moving the subcategories
   * (after the target's own children, in their current order), moving or detaching the products and their main category,
   * and the delete. Any failure rolls all of it back. The image file is removed only after the commit.
   *
   * The row lock matters: creating a child or assigning a product takes a shared lock on the category through its foreign
   * key, so such a write waits for this transaction instead of slipping in between the check and the delete. The database
   * also refuses (migration 0077) any delete that still has dependants, as the last line of defence.
   */
  async remove(
    ctx: OrgContext,
    user: AuthUser,
    id: string,
    choice: DeleteCategoryQueryDto = {},
  ): Promise<DeleteCategoryResultDto> {
    const { imagePath, result } = await this.db.withUser(ctx.userId, (tx) =>
      mapErrors(async () => {
        // Lock order: the hierarchy lock first (children are re-parented), then the category row.
        await this.lockHierarchy(tx, ctx.tenantId);
        const [row] = await tx
          .select({ imagePath: categories.imagePath })
          .from(categories)
          .where(
            and(eq(categories.id, id), eq(categories.tenantId, ctx.tenantId)),
          )
          .for('update');
        if (!row) throw notFoundError();

        const deps = await this.readDependencies(tx, ctx.tenantId, id);
        const unresolvedChildren =
          deps.children > 0 && choice.childrenTo === undefined;
        const unresolvedProducts =
          deps.products > 0 && choice.productsTo === undefined;
        if (unresolvedChildren || unresolvedProducts) {
          const children = unresolvedChildren ? deps.children : 0;
          const products = unresolvedProducts ? deps.products : 0;
          const parts = [
            children > 0 && plural(children, 'subcategory', 'subcategories'),
            products > 0 && plural(products, 'product', 'products'),
          ].filter(Boolean);
          throw new AppException(
            'CONFLICT',
            `This category still has ${parts.join(' and ')}. Move or remove them first, then delete it.`,
            {
              code: 'CATEGORY_HAS_DEPENDENCIES',
              details: { children, products },
            },
          );
        }

        // Validate where things go before changing anything.
        let childTarget: string | null = null;
        if (deps.children > 0 && choice.childrenTo !== 'root') {
          childTarget = choice.childrenTo as string;
          const [target] = await tx
            .select({ id: categories.id })
            .from(categories)
            .where(
              and(
                eq(categories.id, childTarget),
                eq(categories.tenantId, ctx.tenantId),
              ),
            );
          if (!target)
            throw invalid(
              'The category for the subcategories no longer exists.',
              { childrenTo: 'Choose another category' },
              'PARENT_NOT_FOUND',
            );
          if (
            childTarget === id ||
            (await this.isInSubtree(tx, ctx.tenantId, id, childTarget))
          )
            throw cycleError(
              'The subcategories cannot be moved into the category being deleted, or into one of its own subcategories.',
            );
        }
        let productTarget: string | null = null;
        if (deps.products > 0 && choice.productsTo !== 'none') {
          productTarget = choice.productsTo as string;
          if (productTarget === id)
            throw invalid(
              'Choose a different category for the products.',
              { productsTo: 'Choose another category' },
              'CATEGORY_TARGET_INVALID',
            );
          const [target] = await tx
            .select({ id: categories.id })
            .from(categories)
            .where(
              and(
                eq(categories.id, productTarget),
                eq(categories.tenantId, ctx.tenantId),
              ),
            );
          if (!target)
            throw invalid(
              'The category for the products no longer exists.',
              { productsTo: 'Choose another category' },
              'CATEGORY_NOT_FOUND',
            );
        }

        if (deps.children > 0) {
          // After the target's own children, in the order they have now, so display orders never tie.
          const base = await this.nextOrder(tx, ctx.tenantId, id, childTarget);
          await tx.execute(sql`
            update public.categories c
            set parent_id = ${childTarget}::uuid, display_order = ${base} + r.rn - 1
            from (select id, row_number() over (order by display_order, name, id) as rn
                  from public.categories
                  where tenant_id = ${ctx.tenantId} and parent_id = ${id}) r
            where c.id = r.id and c.tenant_id = ${ctx.tenantId}
          `);
        }

        if (deps.products > 0) {
          if (productTarget) {
            await tx.execute(sql`
              insert into public.product_categories (tenant_id, product_id, category_id)
              select ${ctx.tenantId}::uuid, a.id, ${productTarget}::uuid
              from (
                select p.id from public.products p
                where p.tenant_id = ${ctx.tenantId}
                  and (p.category_id = ${id}
                       or exists (select 1 from public.product_categories pc
                                  where pc.product_id = p.id and pc.tenant_id = p.tenant_id and pc.category_id = ${id}))
              ) a
              on conflict (tenant_id, product_id, category_id) do nothing
            `);
            await tx.execute(sql`
              update public.products set category_id = ${productTarget}::uuid
              where tenant_id = ${ctx.tenantId} and category_id = ${id}
            `);
          } else {
            // Only taken out of this category: the oldest remaining assignment becomes the main category, or none is left.
            await tx.execute(sql`
              update public.products p
              set category_id = (
                select pc.category_id from public.product_categories pc
                where pc.product_id = p.id and pc.tenant_id = p.tenant_id and pc.category_id <> ${id}
                order by pc.created_at, pc.category_id limit 1)
              where p.tenant_id = ${ctx.tenantId} and p.category_id = ${id}
            `);
          }
          await tx.execute(sql`
            delete from public.product_categories
            where tenant_id = ${ctx.tenantId} and category_id = ${id}
          `);
        }

        await tx
          .delete(categories)
          .where(
            and(eq(categories.id, id), eq(categories.tenantId, ctx.tenantId)),
          );
        return {
          imagePath: row.imagePath,
          result: {
            movedChildren: deps.children,
            movedProducts: productTarget ? deps.products : 0,
            detachedProducts:
              deps.products > 0 && !productTarget ? deps.products : 0,
            uncategorisedProducts:
              deps.products > 0 && !productTarget ? deps.orphaned : 0,
          },
        };
      }),
    );
    if (imagePath)
      await this.references.removeUnreferencedObjects(user, ctx.tenantId, [
        imagePath,
      ]);
    return result;
  }
}
