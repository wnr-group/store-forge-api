import { Injectable } from '@nestjs/common';
import { and, asc, eq, ne, sql } from 'drizzle-orm';
import { conflict, invalid, notFound } from '../../common/app.exception.js';
import { mapErrors } from '../../common/db-errors.js';
import type {
  AuthUser,
  OrgContext,
} from '../../common/interfaces/request-context.js';
import {
  DatabaseService,
  rowsOf,
  type DbTx,
} from '../../database/database.service.js';
import {
  orders,
  products,
  stores,
  type Store,
} from '../../database/schema/index.js';
import { StorageReferencesService } from '../storage/storage-references.service.js';
import { storeFolder } from '../storage/storage-paths.js';
import type { StoreDto, UpdateStoreDto } from './store.dto.js';

export const toStoreDto = (s: Store, currencyLocked: boolean): StoreDto => ({
  id: s.id,
  name: s.name,
  slug: s.slug,
  description: s.description,
  logoPath: s.logoUrl,
  metaTitle: s.metaTitle,
  metaDescription: s.metaDescription,
  contactEmail: s.contactEmail,
  contactPhone: s.contactPhone,
  currency: s.currency,
  timezone: s.timezone,
  status: s.status,
  currencyLocked,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});

/**
 * Amounts are stored in the currency's minor units, so a store's currency is fixed once IT has any product or order. Each store has
 * its own catalog and orders, so this looks at that one store (a database function that also checks the caller's access to it).
 */
export async function hasMoneyData(
  tx: DbTx,
  storeId: string,
): Promise<boolean> {
  const rows = rowsOf<{ ok: boolean }>(
    await tx.execute(
      sql`select public.store_has_money_data(${storeId}::uuid) as ok`,
    ),
  );
  return rows[0]?.ok === true;
}

/**
 * The organization's primary store: its oldest one that is not archived. Tenant-wide defaults (currency, timezone) are read
 * from it; anything that belongs to ONE store must use getStoreInTx / requireStore so an explicit choice is honoured.
 */
export async function getPrimaryStoreInTx(
  tx: DbTx,
  tenantId: string,
): Promise<Store | null> {
  const [store] = await tx
    .select()
    .from(stores)
    .where(and(eq(stores.tenantId, tenantId), ne(stores.status, 'archived')))
    .orderBy(asc(stores.createdAt), asc(stores.id))
    .limit(1);
  return store ?? null;
}

/**
 * The store a request is about: the one it selected explicitly (X-Store-Id), looked up INSIDE the caller's organization
 * and never archived; with no selection, the primary store. A selected store that is not found is NOT replaced by the
 * primary one: acting on the wrong store silently is worse than failing.
 */
export async function getStoreInTx(
  tx: DbTx,
  ctx: Pick<OrgContext, 'tenantId' | 'storeId'>,
): Promise<Store | null> {
  if (!ctx.storeId) return getPrimaryStoreInTx(tx, ctx.tenantId);
  const [store] = await tx
    .select()
    .from(stores)
    .where(
      and(
        eq(stores.id, ctx.storeId),
        eq(stores.tenantId, ctx.tenantId),
        ne(stores.status, 'archived'),
      ),
    )
    .limit(1);
  return store ?? null;
}

@Injectable()
export class StoreService {
  constructor(
    private readonly db: DatabaseService,
    private readonly references: StorageReferencesService,
  ) {}

  async get(ctx: OrgContext): Promise<StoreDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const store = await getStoreInTx(tx, ctx);
      if (!store)
        throw notFound(
          'This workspace does not have a store.',
          'STORE_NOT_FOUND',
        );
      return toStoreDto(store, await hasMoneyData(tx, store.id));
    });
  }

  /**
   * Updates the primary store. Same rules as the Next.js action: the store row is locked; the logo must be an
   * existing object directly under this organization's `store/` folder (verified under the path lock); the slug must
   * be available; the currency is locked once products or orders exist; the previous logo file is removed after the
   * update commits, if nothing else references it.
   */
  async update(
    ctx: OrgContext,
    user: AuthUser,
    dto: UpdateStoreDto,
  ): Promise<StoreDto> {
    return this.updateStore(ctx, user, dto, ctx.storeId);
  }

  /**
   * The update behind PATCH /store (the primary store, or the one selected with X-Store-Id) and PATCH /stores/:storeId.
   * The store is always looked up inside the caller's organization; an archived store cannot be edited.
   */
  async updateStore(
    ctx: OrgContext,
    user: AuthUser,
    dto: UpdateStoreDto & { redirectToPrimaryDomain?: boolean },
    storeId?: string,
  ): Promise<StoreDto> {
    const saved = await mapErrors(() =>
      this.db.withUser(ctx.userId, async (tx) => {
        const [store] = await tx
          .select()
          .from(stores)
          .where(
            storeId
              ? and(eq(stores.id, storeId), eq(stores.tenantId, ctx.tenantId))
              : and(
                  eq(stores.tenantId, ctx.tenantId),
                  ne(stores.status, 'archived'),
                ),
          )
          .orderBy(asc(stores.createdAt), asc(stores.id))
          .limit(1)
          .for('update');
        if (!store)
          throw notFound(
            'This workspace does not have a store.',
            'STORE_NOT_FOUND',
          );
        if (store.status === 'archived')
          throw conflict(
            'This store is archived. Restore it before changing it.',
            undefined,
            'STORE_ARCHIVED',
          );

        const next = {
          name: dto.name ?? store.name,
          slug: dto.slug ?? store.slug,
          description:
            dto.description !== undefined ? dto.description : store.description,
          metaTitle:
            dto.metaTitle !== undefined ? dto.metaTitle : store.metaTitle,
          metaDescription:
            dto.metaDescription !== undefined
              ? dto.metaDescription
              : store.metaDescription,
          contactEmail:
            dto.contactEmail !== undefined
              ? dto.contactEmail
              : store.contactEmail,
          contactPhone:
            dto.contactPhone !== undefined
              ? dto.contactPhone
              : store.contactPhone,
          currency: dto.currency ?? store.currency,
          timezone: dto.timezone ?? store.timezone,
          logoPath: dto.logoPath !== undefined ? dto.logoPath : store.logoUrl,
        };

        // Lock the path, THEN check the object exists (see StorageReferencesService.verifyObjectsUnderLock).
        let logo: string | null = null;
        if (next.logoPath) {
          logo =
            next.logoPath === store.logoUrl
              ? store.logoUrl
              : (
                  await this.references.verifyObjectsUnderLock(
                    tx,
                    user.token,
                    storeFolder(ctx.tenantId),
                    [next.logoPath],
                  )
                )[0].path;
          // Locked so a path cannot be saved as both the logo and the template hero image at the same time.
          const clash = rowsOf<{ one: number }>(
            await tx.execute(
              sql`select 1 as one from public.store_template_settings where store_id = ${store.id} and hero_image_path = ${logo} limit 1`,
            ),
          );
          if (clash.length)
            throw invalid(
              'That image is already used as the template hero image. Upload a different image.',
              { logoPath: 'Already used as the hero image' },
              'LOGO_IN_USE_AS_HERO',
            );
        }

        if (next.slug !== store.slug) {
          const rows = rowsOf<{ ok: boolean }>(
            await tx.execute(
              sql`select public.is_store_slug_available(${next.slug}) as ok`,
            ),
          );
          if (!rows[0]?.ok)
            throw conflict(
              'That store address is not available.',
              { slug: 'This store address is not available.' },
              'STORE_SLUG_TAKEN',
            );
        }
        if (
          next.currency !== store.currency &&
          (await hasMoneyData(tx, store.id))
        )
          throw invalid(
            'Currency cannot be changed once you have products or orders.',
            { currency: 'Locked: prices already exist' },
            'CURRENCY_LOCKED',
          );

        const [row] = await tx
          .update(stores)
          .set({
            name: next.name,
            slug: next.slug,
            description: next.description,
            metaTitle: next.metaTitle,
            metaDescription: next.metaDescription,
            contactEmail: next.contactEmail,
            contactPhone: next.contactPhone,
            currency: next.currency,
            timezone: next.timezone,
            logoUrl: logo,
            redirectToPrimaryDomain:
              dto.redirectToPrimaryDomain ?? store.redirectToPrimaryDomain,
          })
          .where(
            and(eq(stores.id, store.id), eq(stores.tenantId, ctx.tenantId)),
          )
          .returning();
        return {
          store: row,
          previousLogo: store.logoUrl,
          currencyLocked: await hasMoneyData(tx, store.id),
        };
      }),
    );

    if (saved.previousLogo && saved.previousLogo !== saved.store.logoUrl)
      await this.references.removeUnreferencedObjects(user, ctx.tenantId, [
        saved.previousLogo,
      ]);
    return toStoreDto(saved.store, saved.currencyLocked);
  }
}
