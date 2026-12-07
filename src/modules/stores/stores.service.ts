import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  conflict,
  forbidden,
  invalid,
  notFound,
} from '../../common/app.exception.js';
import { mapErrors } from '../../common/db-errors.js';
import { Paginated } from '../../common/dto/api-response.dto.js';
import { likeTerm, offsetOf } from '../../common/dto/pagination-query.dto.js';
import type {
  AuthUser,
  OrgContext,
} from '../../common/interfaces/request-context.js';
import { slugCandidates } from '../../common/utils/store-slug.js';
import {
  DatabaseService,
  rowsOf,
  type DbTx,
} from '../../database/database.service.js';
import {
  memberships,
  profiles,
  storeDomains,
  storeMembers,
  stores,
} from '../../database/schema/index.js';
import { EntitlementsService } from '../entitlements/entitlements.service.js';
import { listTeamRows } from '../team/team.service.js';
import {
  getPrimaryStoreInTx,
  StoreService,
  toStoreDto,
} from '../store/store.service.js';
import type {
  CreateStoreDto,
  ManagedStoreDto,
  SetStoreMembersDto,
  SlugAvailabilityDto,
  StoreMemberDto,
  StoreListQueryDto,
  StoreUsageDto,
  UpdateManagedStoreDto,
} from './stores.dto.js';

const storeNotFound = () =>
  notFound('That store could not be found.', 'STORE_NOT_FOUND');

/** Creating, archiving and restoring stores changes what the organization pays for, so only its Owner may do it. */
function assertOwner(ctx: OrgContext) {
  if (ctx.role !== 'owner')
    throw forbidden(
      'Only the organization Owner can create, archive or restore stores.',
      'STORE_OWNER_ONLY',
    );
}

// Counted per store inside the same query, so a page of stores costs one round trip. The outer column is written out because
// Drizzle drops the table name from a column in a single-table select, which would bind it to the subquery's own `id`.
const currencyLocked = sql<boolean>`public.store_has_money_data("stores"."id")`;
const domainCount = sql<number>`(select count(*)::int from ${storeDomains} d where d.store_id = "stores"."id")`;
const primaryDomain = sql<
  string | null
>`(select d.domain from ${storeDomains} d where d.store_id = "stores"."id" and d.is_primary limit 1)`;

type StoreRow = {
  store: typeof stores.$inferSelect;
  currencyLocked: boolean;
  domainCount: number;
  primaryDomain: string | null;
};

const toManagedDto = (r: StoreRow): ManagedStoreDto => ({
  ...toStoreDto(r.store, r.currencyLocked),
  subdomain: r.store.subdomain,
  archivedAt: r.store.archivedAt,
  redirectToPrimaryDomain: r.store.redirectToPrimaryDomain,
  domainCount: r.domainCount,
  primaryDomain: r.primaryDomain,
});

/**
 * Multi-store management. Every query is filtered by the caller's organization (from the verified membership, never from
 * the request), and a store id from the URL only ever selects among THAT organization's stores: a foreign id is "not found".
 *
 * What belongs to a store and what is shared: themes, templates, pages, reviews and domains are per store. Products, categories,
 * orders, customers and inventory are shared by all stores of the organization (see docs/MULTI_STORE.md).
 */
@Injectable()
export class StoresService {
  constructor(
    private readonly db: DatabaseService,
    private readonly entitlements: EntitlementsService,
    private readonly storeSettings: StoreService,
  ) {}

  private async fetchOne(
    tx: DbTx,
    tenantId: string,
    storeId: string,
  ): Promise<StoreRow | null> {
    const [row] = await tx
      .select({ store: stores, currencyLocked, domainCount, primaryDomain })
      .from(stores)
      .where(and(eq(stores.id, storeId), eq(stores.tenantId, tenantId)))
      .limit(1);
    return row ?? null;
  }

  async list(
    ctx: OrgContext,
    q: StoreListQueryDto,
  ): Promise<Paginated<ManagedStoreDto>> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const where: (SQL | undefined)[] = [eq(stores.tenantId, ctx.tenantId)];
      if (q.status === 'active') where.push(ne(stores.status, 'archived'));
      if (q.status === 'archived') where.push(eq(stores.status, 'archived'));
      if (q.search) {
        const term = likeTerm(q.search);
        where.push(or(ilike(stores.name, term), ilike(stores.slug, term)));
      }
      const dir = q.sortOrder === 'asc' ? asc : desc;
      const order =
        q.sortBy === 'name' ? dir(stores.name) : dir(stores.createdAt);
      const cond = and(...where) as SQL;
      const [rows, [{ total }]] = await Promise.all([
        tx
          .select({ store: stores, currencyLocked, domainCount, primaryDomain })
          .from(stores)
          .where(cond)
          .orderBy(order, asc(stores.id))
          .limit(q.limit)
          .offset(offsetOf(q)),
        tx
          .select({ total: sql<number>`count(*)::int` })
          .from(stores)
          .where(cond),
      ]);
      return new Paginated(
        rows.map((r) => toManagedDto(r)),
        { page: q.page, limit: q.limit, total },
      );
    });
  }

  /**
   * The store of this organization with that address, for a dashboard opened on the store's own host. The host only SELECTS
   * among the caller's organizations: membership is already verified, and another organization's store is "not found".
   * Archived stores are not found: they have no public host, and their dashboard is closed until they are restored.
   */
  async getBySlug(ctx: OrgContext, slug: string): Promise<ManagedStoreDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const [found] = await tx
        .select({ id: stores.id })
        .from(stores)
        .where(
          and(
            eq(stores.slug, slug),
            eq(stores.tenantId, ctx.tenantId),
            ne(stores.status, 'archived'),
          ),
        )
        .limit(1);
      if (!found) throw storeNotFound();
      const row = await this.fetchOne(tx, ctx.tenantId, found.id);
      if (!row) throw storeNotFound();
      return toManagedDto(row);
    });
  }

  async get(ctx: OrgContext, storeId: string): Promise<ManagedStoreDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const row = await this.fetchOne(tx, ctx.tenantId, storeId);
      if (!row) throw storeNotFound();
      return toManagedDto(row);
    });
  }

  private async slugAvailable(tx: DbTx, slug: string): Promise<boolean> {
    return (
      rowsOf<{ ok: boolean }>(
        await tx.execute(
          sql`select public.is_store_slug_available(${slug}) as ok`,
        ),
      )[0]?.ok === true
    );
  }

  async slugAvailability(
    ctx: OrgContext,
    slug: string,
  ): Promise<SlugAvailabilityDto> {
    const available = await this.db.withUser(ctx.userId, (tx) =>
      this.slugAvailable(tx, slug),
    );
    return { slug, available };
  }

  /**
   * Who may work in this store: every member of the organization, with whether they have been given access. Owner only: it
   * is how the Owner decides what each store's team sees.
   */
  async listMembers(
    ctx: OrgContext,
    storeId: string,
  ): Promise<StoreMemberDto[]> {
    assertOwner(ctx);
    return this.db.withUser(ctx.userId, async (tx) => {
      if (!(await this.fetchOne(tx, ctx.tenantId, storeId)))
        throw storeNotFound();
      const [team, assigned] = await Promise.all([
        listTeamRows(tx, ctx.tenantId),
        tx
          .select({ userId: storeMembers.userId })
          .from(storeMembers)
          .where(eq(storeMembers.storeId, storeId)),
      ]);
      const has = new Set(assigned.map((a) => a.userId));
      return team
        .filter((m) => m.status === 'active')
        .map((m) => ({
          userId: m.userId,
          fullName: m.fullName,
          email: m.email,
          role: m.role,
          hasAccess: m.role === 'owner' || has.has(m.userId),
        }));
    });
  }

  /** Replaces the list of members who may work in this store. Owner only; people from other organizations are refused. */
  async setMembers(
    ctx: OrgContext,
    storeId: string,
    dto: SetStoreMembersDto,
  ): Promise<StoreMemberDto[]> {
    assertOwner(ctx);
    const wanted = [...new Set(dto.userIds)];
    await this.db.withUser(ctx.userId, async (tx) => {
      if (!(await this.fetchOne(tx, ctx.tenantId, storeId)))
        throw storeNotFound();
      const found = wanted.length
        ? await tx
            .select({ userId: memberships.userId, role: memberships.role })
            .from(memberships)
            .where(
              and(
                eq(memberships.tenantId, ctx.tenantId),
                inArray(memberships.userId, wanted),
              ),
            )
        : [];
      if (found.length !== wanted.length)
        throw invalid(
          'Every person must be a member of your organization.',
          { userIds: 'Choose members of your organization' },
          'MEMBER_NOT_FOUND',
        );
      // The Owner always has access to every store and needs no row.
      const valid = found.filter((f) => f.role !== 'owner');
      await tx
        .delete(storeMembers)
        .where(
          and(
            eq(storeMembers.storeId, storeId),
            eq(storeMembers.tenantId, ctx.tenantId),
          ),
        );
      if (valid.length)
        await tx.insert(storeMembers).values(
          valid.map((v) => ({
            storeId,
            tenantId: ctx.tenantId,
            userId: v.userId,
          })),
        );
    });
    return this.listMembers(ctx, storeId);
  }

  /** Plan, stores in use and the most the plan allows. Archived stores are reported but not counted. */
  async usage(ctx: OrgContext): Promise<StoreUsageDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const e = await this.entitlements.load(tx, ctx.tenantId);
      const used =
        (await this.entitlements.usage(tx, ctx.tenantId, ['stores'])).stores ??
        0;
      const [{ archived }] = await tx
        .select({ archived: sql<number>`count(*)::int` })
        .from(stores)
        .where(
          and(eq(stores.tenantId, ctx.tenantId), eq(stores.status, 'archived')),
        );
      const { hard, soft } = e.limits.stores;
      const remaining = hard === null ? null : Math.max(0, hard - used);
      const limitReached = hard !== null && used >= hard;
      return {
        planCode: e.planCode,
        planName: e.planName,
        subscriptionStatus: e.subscriptionStatus,
        used,
        archived,
        max: hard,
        softLimit: soft,
        remaining,
        canCreate: e.entitled && !limitReached,
        limitReached,
      };
    });
  }

  async create(ctx: OrgContext, dto: CreateStoreDto): Promise<ManagedStoreDto> {
    assertOwner(ctx);
    const created = await mapErrors(() =>
      this.db.withUser(ctx.userId, async (tx) => {
        // Takes a per-organization lock, so two simultaneous requests cannot both squeeze under the limit.
        await this.entitlements.assertWithinLimit(tx, ctx.tenantId, 'stores');

        // Each store is its own business: its own catalog, orders and currency. The new store starts from the first store's
        // currency and timezone only as a convenience; the person can choose others.
        const primary = await getPrimaryStoreInTx(tx, ctx.tenantId);
        const currency = dto.currency ?? primary?.currency ?? 'INR';

        let slug: string | undefined;
        if (dto.slug) {
          if (!(await this.slugAvailable(tx, dto.slug)))
            throw conflict(
              'That store address is not available.',
              { slug: 'This store address is not available.' },
              'STORE_SLUG_TAKEN',
            );
          slug = dto.slug;
        } else {
          for (const candidate of slugCandidates(dto.name))
            if (await this.slugAvailable(tx, candidate)) {
              slug = candidate;
              break;
            }
          if (!slug)
            throw conflict(
              'We could not find a free address for that store name. Choose an address yourself.',
              { slug: 'Choose an address' },
              'STORE_SLUG_TAKEN',
            );
        }

        const [row] = await tx
          .insert(stores)
          .values({
            tenantId: ctx.tenantId,
            name: dto.name,
            slug,
            // Written by the stores_set_subdomain trigger ({slug}-{organization public id}); never taken from a request.
            subdomain: '',
            description: dto.description ?? null,
            currency,
            timezone: dto.timezone ?? primary?.timezone ?? 'Asia/Kolkata',
          })
          .returning({ id: stores.id });
        return row.id;
      }),
    );
    return this.get(ctx, created);
  }

  async update(
    ctx: OrgContext,
    user: AuthUser,
    storeId: string,
    dto: UpdateManagedStoreDto,
  ): Promise<ManagedStoreDto> {
    await this.storeSettings.updateStore(ctx, user, dto, storeId);
    return this.get(ctx, storeId);
  }

  /**
   * Archiving keeps every row (products and orders are shared, themes and pages stay with the store), hides the store from
   * its public address and frees a slot of the plan. It is refused for the last store that is not archived, and for a
   * store a Platform Admin has suspended.
   */
  async archive(ctx: OrgContext, storeId: string): Promise<ManagedStoreDto> {
    assertOwner(ctx);
    await mapErrors(() =>
      this.db.withUser(ctx.userId, async (tx) => {
        // Serializes archives of one organization so two requests cannot archive its last two stores together.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`stores-archive:${ctx.tenantId}`}, 0))`,
        );
        const [store] = await tx
          .select()
          .from(stores)
          .where(and(eq(stores.id, storeId), eq(stores.tenantId, ctx.tenantId)))
          .for('update');
        if (!store) throw storeNotFound();
        if (store.status === 'archived') return;
        if (store.status === 'suspended')
          throw conflict(
            'This store is suspended by StoreForge and cannot be archived.',
            undefined,
            'STORE_SUSPENDED',
          );
        const [{ others }] = await tx
          .select({ others: sql<number>`count(*)::int` })
          .from(stores)
          .where(
            and(
              eq(stores.tenantId, ctx.tenantId),
              ne(stores.status, 'archived'),
              ne(stores.id, storeId),
            ),
          );
        if (others === 0)
          throw conflict(
            'You cannot archive your only store. Create another store first.',
            undefined,
            'LAST_STORE',
          );
        await tx
          .update(stores)
          .set({
            status: 'archived',
            archivedAt: sql`now()`,
            archivedFromStatus: store.status,
          })
          .where(
            and(eq(stores.id, storeId), eq(stores.tenantId, ctx.tenantId)),
          );
      }),
    );
    return this.get(ctx, storeId);
  }

  /** Brings an archived store back. It counts toward the plan again, so the limit is checked first. */
  async restore(ctx: OrgContext, storeId: string): Promise<ManagedStoreDto> {
    assertOwner(ctx);
    await mapErrors(() =>
      this.db.withUser(ctx.userId, async (tx) => {
        const [store] = await tx
          .select()
          .from(stores)
          .where(and(eq(stores.id, storeId), eq(stores.tenantId, ctx.tenantId)))
          .for('update');
        if (!store) throw storeNotFound();
        if (store.status !== 'archived') return;
        await this.entitlements.assertWithinLimit(tx, ctx.tenantId, 'stores');
        await tx
          .update(stores)
          .set({
            status:
              store.archivedFromStatus === 'inactive' ? 'inactive' : 'active',
            archivedAt: null,
            archivedFromStatus: null,
          })
          .where(
            and(eq(stores.id, storeId), eq(stores.tenantId, ctx.tenantId)),
          );
      }),
    );
    return this.get(ctx, storeId);
  }
}
