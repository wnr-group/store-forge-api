import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { conflict, invalid, notFound } from '../../common/app.exception.js';
import { mapErrors } from '../../common/db-errors.js';
import type { OrgContext } from '../../common/interfaces/request-context.js';
import type { AppConfig } from '../../config/configuration.js';
import {
  DatabaseService,
  rowsOf,
  type DbTx,
} from '../../database/database.service.js';
import {
  storeDomains,
  stores,
  type StoreDomain,
} from '../../database/schema/index.js';
import {
  DomainVerificationService,
  type OwnershipResult,
} from './domain-verification.service.js';
import {
  normalizeDomain,
  verificationHost,
  verificationValue,
  type DomainProblem,
} from './domain.util.js';
import type {
  CreateStoreDomainDto,
  StoreDomainDto,
  UpdateStoreDomainDto,
  VerifyDomainResultDto,
} from './stores.dto.js';

/** A safety bound, not a plan limit: keeps one store from collecting an unbounded list. */
export const MAX_DOMAINS_PER_STORE = 20;

const domainNotFound = () =>
  notFound('That domain could not be found.', 'DOMAIN_NOT_FOUND');
const storeNotFound = () =>
  notFound('That store could not be found.', 'STORE_NOT_FOUND');

const PROBLEM_TEXT: Record<DomainProblem, [string, string]> = {
  empty: ['Enter a domain name.', 'DOMAIN_INVALID'],
  has_port: [
    'Enter the domain without a port, for example www.example.com.',
    'DOMAIN_INVALID',
  ],
  invalid: [
    'That is not a valid domain name, for example www.example.com.',
    'DOMAIN_INVALID',
  ],
  reserved: [
    'That domain belongs to the platform and cannot be connected.',
    'DOMAIN_RESERVED',
  ],
};

const VERIFY_MESSAGE: Record<OwnershipResult | 'already_verified', string> = {
  verified: 'Ownership verified.',
  already_verified: 'Ownership was already verified.',
  not_found:
    'We could not find the verification TXT record yet. DNS changes can take a while to spread; check the record and try again.',
  lookup_failed:
    'We could not reach DNS for this domain just now. Try again in a minute.',
};

/**
 * Custom domains of a store. Two independent states are kept:
 *  - verification (ownership): the DNS TXT record was found;
 *  - routing (activation): DNS points at our host and HTTPS answers. Adding a domain here never activates DNS or SSL; the
 *    domain must also be added to the Vercel project (see docs/MULTI_STORE.md).
 * Everything is scoped to the caller's organization AND the store in the URL: a domain id from another store or organization
 * is "not found".
 */
@Injectable()
export class StoreDomainsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly verifier: DomainVerificationService,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}

  private toDto(d: StoreDomain): StoreDomainDto {
    const { aRecord, cname } = this.config.get('customDomains', {
      infer: true,
    });
    return {
      id: d.id,
      storeId: d.storeId,
      domain: d.domain,
      isPrimary: d.isPrimary,
      verificationStatus: d.verificationStatus,
      verifiedAt: d.verifiedAt,
      routingStatus: d.routingStatus,
      lastCheckedAt: d.lastCheckedAt,
      createdAt: d.createdAt,
      dns: {
        ownership: {
          type: 'TXT',
          name: verificationHost(d.domain),
          value: verificationValue(d.verificationToken),
        },
        routing: {
          a: { type: 'A', name: d.domain, value: aRecord },
          cname: { type: 'CNAME', name: d.domain, value: cname },
        },
        hostingNote:
          'DNS alone does not publish the domain. It must also be added to the hosting project (Vercel > Settings > Domains) so a certificate is issued.',
      },
    };
  }

  /** The store, only if it belongs to the caller's organization. */
  private async store(tx: DbTx, ctx: OrgContext, storeId: string) {
    const [store] = await tx
      .select({ id: stores.id, status: stores.status })
      .from(stores)
      .where(and(eq(stores.id, storeId), eq(stores.tenantId, ctx.tenantId)));
    if (!store) throw storeNotFound();
    return store;
  }

  private assertWritable(store: { status: string }) {
    if (store.status === 'archived')
      throw conflict(
        'This store is archived. Restore it before changing its domains.',
        undefined,
        'STORE_ARCHIVED',
      );
  }

  private async find(
    tx: DbTx,
    ctx: OrgContext,
    storeId: string,
    domainId: string,
    lock = false,
  ): Promise<StoreDomain> {
    const q = tx
      .select()
      .from(storeDomains)
      .where(
        and(
          eq(storeDomains.id, domainId),
          eq(storeDomains.storeId, storeId),
          eq(storeDomains.tenantId, ctx.tenantId),
        ),
      );
    const [row] = await (lock ? q.for('update') : q);
    if (!row) throw domainNotFound();
    return row;
  }

  async list(ctx: OrgContext, storeId: string): Promise<StoreDomainDto[]> {
    return this.db.withUser(ctx.userId, async (tx) => {
      await this.store(tx, ctx, storeId);
      const rows = await tx
        .select()
        .from(storeDomains)
        .where(
          and(
            eq(storeDomains.storeId, storeId),
            eq(storeDomains.tenantId, ctx.tenantId),
          ),
        )
        .orderBy(
          desc(storeDomains.isPrimary),
          asc(storeDomains.createdAt),
          asc(storeDomains.id),
        );
      return rows.map((r) => this.toDto(r));
    });
  }

  async create(
    ctx: OrgContext,
    storeId: string,
    dto: CreateStoreDomainDto,
  ): Promise<StoreDomainDto> {
    const normalized = normalizeDomain(
      dto.domain,
      this.config.get('customDomains', { infer: true }).rootDomain,
    );
    if ('problem' in normalized) {
      const [message, code] = PROBLEM_TEXT[normalized.problem];
      throw invalid(message, { domain: message }, code);
    }
    const { domain } = normalized;

    const row = await mapErrors(() =>
      this.db.withUser(ctx.userId, async (tx) => {
        const store = await this.store(tx, ctx, storeId);
        this.assertWritable(store);
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`store-domains:${storeId}`}, 0))`,
        );
        const [{ n }] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(storeDomains)
          .where(eq(storeDomains.storeId, storeId));
        if (n >= MAX_DOMAINS_PER_STORE)
          throw conflict(
            `A store can have at most ${MAX_DOMAINS_PER_STORE} domains.`,
            undefined,
            'DOMAIN_LIMIT_REACHED',
          );
        const claimed = rowsOf<{ c: boolean }>(
          await tx.execute(
            sql`select public.store_domain_is_claimed(${domain}, ${storeId}::uuid) as c`,
          ),
        )[0]?.c;
        if (claimed)
          throw conflict(
            'That domain is already connected to another store.',
            { domain: 'This domain is already in use.' },
            'DOMAIN_TAKEN',
          );
        const [created] = await tx
          .insert(storeDomains)
          .values({
            tenantId: ctx.tenantId,
            storeId,
            domain,
            verificationToken: randomBytes(24).toString('hex'),
          })
          .returning();
        return created;
      }),
    );
    return this.toDto(row);
  }

  async setPrimary(
    ctx: OrgContext,
    storeId: string,
    domainId: string,
    dto: UpdateStoreDomainDto,
  ): Promise<StoreDomainDto> {
    const row = await mapErrors(() =>
      this.db.withUser(ctx.userId, async (tx) => {
        const store = await this.store(tx, ctx, storeId);
        this.assertWritable(store);
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`store-domains:${storeId}`}, 0))`,
        );
        const current = await this.find(tx, ctx, storeId, domainId, true);
        if (dto.isPrimary && current.verificationStatus !== 'verified')
          throw conflict(
            'Verify ownership of this domain before making it the primary domain.',
            { isPrimary: 'The domain is not verified yet.' },
            'DOMAIN_NOT_VERIFIED',
          );
        if (dto.isPrimary)
          // The old primary is cleared first: the database allows only one primary per store at any moment.
          await tx
            .update(storeDomains)
            .set({ isPrimary: false })
            .where(
              and(
                eq(storeDomains.storeId, storeId),
                eq(storeDomains.tenantId, ctx.tenantId),
                eq(storeDomains.isPrimary, true),
                ne(storeDomains.id, domainId),
              ),
            );
        const [updated] = await tx
          .update(storeDomains)
          .set({ isPrimary: dto.isPrimary })
          .where(eq(storeDomains.id, domainId))
          .returning();
        return updated;
      }),
    );
    return this.toDto(row);
  }

  async remove(
    ctx: OrgContext,
    storeId: string,
    domainId: string,
  ): Promise<void> {
    await this.db.withUser(ctx.userId, async (tx) => {
      await this.store(tx, ctx, storeId);
      const removed = await tx
        .delete(storeDomains)
        .where(
          and(
            eq(storeDomains.id, domainId),
            eq(storeDomains.storeId, storeId),
            eq(storeDomains.tenantId, ctx.tenantId),
          ),
        )
        .returning({ id: storeDomains.id });
      if (removed.length === 0) throw domainNotFound();
    });
  }

  /**
   * Checks ownership (DNS TXT) while the domain is unverified, then, once it is verified, whether it is routed. The DNS and
   * HTTPS lookups run with NO transaction open; the result is written in a second one that re-checks the row.
   */
  async verify(
    ctx: OrgContext,
    storeId: string,
    domainId: string,
  ): Promise<VerifyDomainResultDto> {
    const row = await this.db.withUser(ctx.userId, async (tx) => {
      const store = await this.store(tx, ctx, storeId);
      this.assertWritable(store);
      return this.find(tx, ctx, storeId, domainId);
    });

    const ownership: OwnershipResult | 'already_verified' =
      row.verificationStatus === 'verified'
        ? 'already_verified'
        : await this.verifier.checkOwnership(row.domain, row.verificationToken);
    const owned = ownership === 'verified' || ownership === 'already_verified';
    const routing = owned ? await this.verifier.checkRouting(row.domain) : null;

    const saved = await mapErrors(() =>
      this.db.withUser(ctx.userId, async (tx) => {
        const current = await this.find(tx, ctx, storeId, domainId, true);
        // The row may have changed while DNS was being asked: only an unchanged domain takes the result.
        if (current.verificationToken !== row.verificationToken)
          throw conflict(
            'The domain changed while it was being checked. Try again.',
            undefined,
            'DOMAIN_CHANGED',
          );
        const now = sql`now()`;
        const [updated] = await tx
          .update(storeDomains)
          .set({
            lastCheckedAt: now,
            ...(ownership === 'verified'
              ? { verificationStatus: 'verified', verifiedAt: now }
              : ownership === 'not_found'
                ? { verificationStatus: 'failed' }
                : {}),
            ...(routing
              ? { routingStatus: routing, routingCheckedAt: now }
              : {}),
          })
          .where(eq(storeDomains.id, domainId))
          .returning();
        return updated;
      }),
    );
    return {
      domain: this.toDto(saved),
      ownership,
      message: VERIFY_MESSAGE[ownership],
    };
  }
}
