import { Injectable } from '@nestjs/common';
import { invalid, notFound } from '../../common/app.exception.js';
import { mapErrors } from '../../common/db-errors.js';
import type { OrgContext } from '../../common/interfaces/request-context.js';
import { DatabaseService, type DbTx } from '../../database/database.service.js';
import type {
  AddProductCategoriesDto,
  BulkProductCategoriesDto,
  BulkProductCategoriesResultDto,
  ReplaceProductCategoriesDto,
} from './product-categories.dto.js';
import { finalSet } from './product-categories.rules.js';
import {
  applyAssignments,
  assertCategoriesExist,
  listAssigned,
  loadStates,
  type AssignedCategory,
} from './product-categories.store.js';

const productNotFound = () =>
  notFound('That product no longer exists.', 'PRODUCT_NOT_FOUND');

type Mode = 'add' | 'replace' | 'remove';

/** Assigning products to categories. The rules and queries live in `product-categories.store.ts` and `.rules.ts`. */
@Injectable()
export class ProductCategoriesService {
  constructor(private readonly db: DatabaseService) {}

  async list(ctx: OrgContext, productId: string): Promise<AssignedCategory[]> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const state = (
        await loadStates(tx, ctx.tenantId, [productId], { lock: false })
      ).get(productId);
      if (!state) throw productNotFound();
      return listAssigned(tx, ctx.tenantId, productId, state.primary);
    });
  }

  /** One transaction: lock the product, check the categories, change the assignments and the primary, read the result. */
  private change(
    ctx: OrgContext,
    productId: string,
    mode: Mode,
    categoryIds: string[],
    primaryCategoryId?: string | null,
  ): Promise<AssignedCategory[]> {
    return this.db.withUser(ctx.userId, (tx) =>
      mapErrors(async () => {
        const state = (await loadStates(tx, ctx.tenantId, [productId])).get(
          productId,
        );
        if (!state) throw productNotFound();
        if (mode !== 'remove')
          await assertCategoriesExist(tx, ctx.tenantId, categoryIds);
        const final = finalSet(
          mode,
          state.rows.map((r) => r.categoryId),
          categoryIds,
        );
        const requested = primaryCategoryId ?? undefined;
        if (requested && !final.includes(requested))
          throw invalid(
            'The main category must be one of the product categories.',
            { primaryCategoryId: 'Choose one of the selected categories' },
            'PRIMARY_CATEGORY_NOT_ASSIGNED',
          );
        const result = await applyAssignments(tx, ctx.tenantId, state, final, {
          requested,
          requestOrder: categoryIds,
        });
        return listAssigned(tx, ctx.tenantId, productId, result.primary);
      }),
    );
  }

  replace(
    ctx: OrgContext,
    productId: string,
    dto: ReplaceProductCategoriesDto,
  ) {
    return this.change(
      ctx,
      productId,
      'replace',
      dto.categoryIds,
      dto.primaryCategoryId,
    );
  }

  add(ctx: OrgContext, productId: string, dto: AddProductCategoriesDto) {
    return this.change(
      ctx,
      productId,
      'add',
      dto.categoryIds,
      dto.primaryCategoryId,
    );
  }

  /** Removing something that is not assigned changes nothing and still succeeds, so a retry is safe. */
  remove(ctx: OrgContext, productId: string, categoryId: string) {
    return this.change(ctx, productId, 'remove', [categoryId]);
  }

  /**
   * The same categories for many products, all or nothing. Every product and category must belong to the organization,
   * otherwise nothing is changed. The products are locked in id order.
   */
  async bulk(
    ctx: OrgContext,
    dto: BulkProductCategoriesDto,
  ): Promise<BulkProductCategoriesResultDto> {
    return this.db.withUser(ctx.userId, (tx) =>
      mapErrors(async () => {
        const states = await loadStates(tx, ctx.tenantId, dto.productIds);
        if (states.size !== dto.productIds.length)
          throw invalid(
            'One or more of the selected products no longer exist.',
            { productIds: 'Choose products from your store' },
            'PRODUCT_NOT_FOUND',
          );
        await assertCategoriesExist(tx, ctx.tenantId, dto.categoryIds);
        return this.applyToAll(tx, ctx, states, dto);
      }),
    );
  }

  private async applyToAll(
    tx: DbTx,
    ctx: OrgContext,
    states: Awaited<ReturnType<typeof loadStates>>,
    dto: BulkProductCategoriesDto,
  ): Promise<BulkProductCategoriesResultDto> {
    let updatedProducts = 0;
    let assignmentsAdded = 0;
    let assignmentsRemoved = 0;
    for (const state of states.values()) {
      const final = finalSet(
        dto.mode,
        state.rows.map((r) => r.categoryId),
        dto.categoryIds,
      );
      const r = await applyAssignments(tx, ctx.tenantId, state, final, {
        requestOrder: dto.categoryIds,
      });
      assignmentsAdded += r.added;
      assignmentsRemoved += r.removed;
      if (r.added + r.removed > 0 || r.primary !== state.primary)
        updatedProducts++;
    }
    return {
      mode: dto.mode,
      matchedProducts: states.size,
      updatedProducts,
      assignmentsAdded,
      assignmentsRemoved,
    };
  }
}
