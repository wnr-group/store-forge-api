import { Injectable } from '@nestjs/common';
import { and, asc, eq, ilike, gte, lte, or, sql, type SQL } from 'drizzle-orm';
import { notFound } from '../../common/app.exception.js';
import { Paginated } from '../../common/dto/api-response.dto.js';
import { likeTerm, offsetOf } from '../../common/dto/pagination-query.dto.js';
import type { OrgContext } from '../../common/interfaces/request-context.js';
import { DatabaseService, rowsOf } from '../../database/database.service.js';
import { categories, products } from '../../database/schema/index.js';
import {
  effectiveStock,
  productListColumns,
  stockCondition,
} from '../products/products.list-sql.js';
import { getPrimaryStoreInTx } from '../store/store.service.js';
import type {
  CategoryProductItemDto,
  CategoryProductsQueryDto,
} from './categories.dto.js';
import { parsePriceBounds } from './category-products.rules.js';

/**
 * The products of a category: the ones assigned to it, and optionally those of every category inside it.
 *
 * A product is listed when it EXISTS in the chosen set of categories, so it is one row however many of those categories
 * it is in. The rows and the total use the same condition, and the sort ends with the product id, so pages are stable.
 */
@Injectable()
export class CategoryProductsService {
  constructor(private readonly db: DatabaseService) {}

  /** The category and everything inside it, at any depth (loop-safe). A `select id` to use inside `IN (...)`. */
  private subtreeIds(tenantId: string, categoryId: string): SQL {
    return sql`with recursive sub as (
        select c.id, array[c.id] as path
        from public.categories c
        where c.tenant_id = ${tenantId} and c.id = ${categoryId}
        union all
        select c.id, s.path || c.id
        from public.categories c
        join sub s on c.parent_id = s.id
        where c.tenant_id = ${tenantId} and not c.id = any (s.path)
      )
      select id from sub`;
  }

  async list(
    ctx: OrgContext,
    categoryId: string,
    q: CategoryProductsQueryDto,
  ): Promise<Paginated<CategoryProductItemDto>> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const [category] = await tx
        .select({ id: categories.id })
        .from(categories)
        .where(
          and(
            eq(categories.id, categoryId),
            eq(categories.tenantId, ctx.tenantId),
          ),
        );
      if (!category)
        throw notFound('That category no longer exists.', 'CATEGORY_NOT_FOUND');

      let price: { min?: number; max?: number } = {};
      if (q.min_price !== undefined || q.max_price !== undefined) {
        const store = await getPrimaryStoreInTx(tx, ctx.tenantId);
        if (!store)
          throw notFound(
            'This workspace does not have a store.',
            'STORE_NOT_FOUND',
          );
        price = parsePriceBounds(q.min_price, q.max_price, store.currency);
      }

      const inCategories =
        q.include_descendants === 'true'
          ? sql`pc.category_id in (${this.subtreeIds(ctx.tenantId, categoryId)})`
          : sql`pc.category_id = ${categoryId}`;

      const where: (SQL | undefined)[] = [
        eq(products.tenantId, ctx.tenantId),
        sql`exists (select 1 from "product_categories" pc
          where pc.tenant_id = "products"."tenant_id" and pc.product_id = "products"."id" and ${inCategories})`,
      ];
      if (q.search) {
        const term = likeTerm(q.search);
        where.push(or(ilike(products.name, term), ilike(products.sku, term)));
      }
      if (q.sku) {
        const term = likeTerm(q.sku);
        where.push(
          sql`(${products.sku} ilike ${term} or exists (select 1 from "product_variants" v
            where v.product_id = "products"."id" and v.tenant_id = "products"."tenant_id" and v.sku ilike ${term}))`,
        );
      }
      if (q.status !== 'all') where.push(eq(products.status, q.status));
      where.push(stockCondition(q.stock_status));
      if (price.min !== undefined)
        where.push(gte(products.priceMinor, price.min));
      if (price.max !== undefined)
        where.push(lte(products.priceMinor, price.max));
      const condition = and(...where) as SQL;

      const key = {
        name: products.name,
        price: products.priceMinor,
        sku: products.sku,
        stock: effectiveStock,
        createdAt: products.createdAt,
      }[q.sort_by];
      // Products without a value (no SKU) always come last, in both directions.
      const order =
        q.sort_order === 'asc'
          ? sql`${key} asc nulls last`
          : sql`${key} desc nulls last`;

      const [rows, [{ total }], counts] = await Promise.all([
        tx
          .select({
            ...productListColumns,
            isDirect: sql<boolean>`exists (select 1 from "product_categories" pd
              where pd.tenant_id = "products"."tenant_id" and pd.product_id = "products"."id" and pd.category_id = ${categoryId})`,
          })
          .from(products)
          .leftJoin(categories, eq(categories.id, products.categoryId))
          .where(condition)
          .orderBy(order, asc(products.id))
          .limit(q.limit)
          .offset(offsetOf(q)),
        tx
          .select({ total: sql<number>`count(*)::int` })
          .from(products)
          .where(condition),
        // Not affected by the filters or the page: what the category holds.
        tx.execute(sql`
          select
            (select count(*)::int from public.product_categories pc
              where pc.tenant_id = ${ctx.tenantId} and pc.category_id = ${categoryId}) as "directCount",
            (select count(distinct pc.product_id)::int from public.product_categories pc
              where pc.tenant_id = ${ctx.tenantId}
                and pc.category_id in (${this.subtreeIds(ctx.tenantId, categoryId)})) as "totalCount"
        `),
      ]);
      const [count] = rowsOf<{ directCount: number; totalCount: number }>(
        counts,
      );
      return new Paginated(rows, {
        page: q.page,
        limit: q.limit,
        total,
        directCount: Number(count?.directCount ?? 0),
        totalCount: Number(count?.totalCount ?? 0),
      });
    });
  }
}
