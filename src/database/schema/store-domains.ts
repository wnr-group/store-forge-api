import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { stores } from './stores.js';
import { tenants } from './tenants.js';

export const DOMAIN_VERIFICATION_STATUSES = [
  'pending',
  'verified',
  'failed',
] as const;
export type DomainVerificationStatus =
  (typeof DOMAIN_VERIFICATION_STATUSES)[number];

/** Routing is separate from ownership: `dns_detected` = DNS points at the host, `active` = HTTPS answers on the domain. */
export const DOMAIN_ROUTING_STATUSES = [
  'pending',
  'dns_detected',
  'active',
] as const;
export type DomainRoutingStatus = (typeof DOMAIN_ROUTING_STATUSES)[number];

/** A custom domain of a store (migration 0081). `domain` is stored normalized: lowercase, no port, no trailing dot. */
export const storeDomains = pgTable(
  'store_domains',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    storeId: uuid('store_id').notNull(),
    domain: text('domain').notNull(),
    isPrimary: boolean('is_primary').notNull().default(false),
    verificationStatus: text('verification_status', {
      enum: DOMAIN_VERIFICATION_STATUSES,
    })
      .notNull()
      .default('pending'),
    verificationToken: text('verification_token').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    routingStatus: text('routing_status', { enum: DOMAIN_ROUTING_STATUSES })
      .notNull()
      .default('pending'),
    routingCheckedAt: timestamp('routing_checked_at', { withTimezone: true }),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'store_domains_store_fk',
      columns: [t.tenantId, t.storeId],
      foreignColumns: [stores.tenantId, stores.id],
    }).onDelete('cascade'),
    unique('store_domains_store_domain_key').on(t.storeId, t.domain),
    check(
      'store_domains_domain_check',
      sql`char_length(${t.domain}) <= 253 AND ${t.domain} ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$'`,
    ),
    check(
      'store_domains_token_check',
      sql`${t.verificationToken} ~ '^[a-f0-9]{32,64}$'`,
    ),
    check(
      'store_domains_verification_check',
      sql`${t.verificationStatus} in ('pending', 'verified', 'failed')`,
    ),
    check(
      'store_domains_routing_check',
      sql`${t.routingStatus} in ('pending', 'dns_detected', 'active')`,
    ),
    check(
      'store_domains_verified_at_check',
      sql`(${t.verificationStatus} = 'verified') = (${t.verifiedAt} is not null)`,
    ),
    check(
      'store_domains_primary_verified_check',
      sql`NOT ${t.isPrimary} OR ${t.verificationStatus} = 'verified'`,
    ),
    check(
      'store_domains_routing_verified_check',
      sql`${t.routingStatus} = 'pending' OR ${t.verificationStatus} = 'verified'`,
    ),
    uniqueIndex('store_domains_verified_domain_key')
      .on(t.domain)
      .where(sql`${t.verificationStatus} = 'verified'`),
    uniqueIndex('store_domains_one_primary_idx')
      .on(t.storeId)
      .where(sql`${t.isPrimary}`),
    index('store_domains_tenant_store_idx').on(t.tenantId, t.storeId),
    index('store_domains_domain_idx').on(t.domain),
  ],
).enableRLS();

export type StoreDomain = typeof storeDomains.$inferSelect;

/** Which stores a member may work in (migration 0082). The Owner needs no rows: the Owner reaches every store of the tenant. */
export const storeMembers = pgTable(
  'store_members',
  {
    storeId: uuid('store_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.storeId, t.userId] }),
    foreignKey({
      name: 'store_members_store_fk',
      columns: [t.tenantId, t.storeId],
      foreignColumns: [stores.tenantId, stores.id],
    }).onDelete('cascade'),
    index('store_members_user_idx').on(t.userId),
    index('store_members_tenant_idx').on(t.tenantId),
  ],
).enableRLS();

export type StoreMember = typeof storeMembers.$inferSelect;
