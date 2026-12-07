import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestDb,
  migrationsAvailable,
  type TestDb,
} from './support/pglite.js';

/**
 * A SECURITY DEFINER function runs as the table owner and ignores row level security, so a function that the request roles can call and
 * that reads a store's tables must itself name the store. This lists every such function in the real schema that does not, so a new
 * function (or a new version of an old one) that forgets the store is caught here, not in production.
 */

/** Tables whose rows belong to one store. */
const STORE_TABLES = [
  'abandoned_carts',
  'categories',
  'collection_products',
  'collections',
  'customer_accounts',
  'customer_addresses',
  'customer_sessions',
  'customers',
  'discount_code_targets',
  'discount_codes',
  'discount_redemptions',
  'inventory_adjustments',
  'inventory_reservations',
  'marketing_integrations',
  'order_addresses',
  'order_items',
  'order_status_history',
  'order_tax_lines',
  'orders',
  'payment_transactions',
  'payment_webhook_events',
  'product_categories',
  'product_images',
  'product_options',
  'product_variants',
  'products',
  'promotional_campaigns',
  'refunds',
  'shipment_items',
  'shipments',
  'shipping_methods',
  'shipping_zone_areas',
  'shipping_zones',
  'tenant_carrier_connections',
  'tenant_cod_config',
  'tenant_marketing_settings',
  'tenant_order_counters',
  'tenant_razorpay_config',
  'tenant_shipping_origin',
  'tenant_shipping_preferences',
  'tenant_tax_settings',
];

/**
 * Functions that are allowed to read store tables without naming a store, and why. Anything not listed must mention the store.
 */
const ALLOWED: Record<string, string> = {
  // Platform staff look across organizations on purpose, and only they can call these.
  platform_assign_owner: 'platform staff',
  platform_get_tenant_store: 'platform staff',
  platform_limit_usage_page: 'platform staff',
  platform_refund_begin: 'platform staff',
  platform_tenant_usage: 'platform staff',
  platform_update_store: 'platform staff',
  platform_usage_page: 'platform staff',
  platform_usage_summary: 'platform staff',
  // Plan limits and activity are organization-wide totals (the plan is bought per organization).
  tenant_usage_counts: 'plan totals are per organization',
  tenant_has_activity_since: 'organization-wide activity',
  tenant_last_activity: 'organization-wide activity',
  tenant_storage_bytes: 'plan totals are per organization',
  // Lists for the scheduled jobs: they return the (tenant, store) pairs to work on, one store at a time.
  tenants_needing_payment_reconciliation:
    'superseded by stores_needing_payment_reconciliation',
  tenants_needing_shipment_sync: 'superseded by stores_needing_shipment_sync',
  tenants_with_expired_reservations:
    'superseded by stores_with_expired_reservations',
  shipments_for_carrier_webhook:
    'superseded by shipments_for_carrier_webhook_stores',
  // Billing and sign-up are organization-level and only read payment rows of their own tables.
  billing_apply_refund_event: 'billing tables',
  billing_refund_processed: 'billing tables',
  signup_apply_payment: 'sign-up tables',
  signup_provision: 'sign-up tables',
  signup_status: 'sign-up tables',
  // Permission helpers read column names / role JSON, not rows.
  is_valid_member_permissions: 'no rows',
  migrate_design_permissions: 'one-off migration helper',
  can_write_storage_object: 'storage path rule',
  // Delete the oldest abandoned carts of ALL stores (retention): a maintenance job.
  purge_stale_abandoned_carts: 'retention job across stores',
  // Anonymous reads already take the store's slug and filter by it.
  store_has_money_data: 'checks one store given by id',
  // Only asks whether a parent category exists in the organization; the foreign key (tenant_id, store_id, parent_id) keeps it in the same store.
  category_exists_in_tenant:
    'existence check; same store is enforced by the foreign key',
};

describe.skipIf(!migrationsAvailable)(
  'store isolation: SQL functions name their store (e2e)',
  () => {
    let db: TestDb;
    beforeAll(async () => {
      db = await createTestDb();
    });
    afterAll(async () => {
      await db?.close();
    });

    it('every callable function that reads a store table mentions the store, or is listed with a reason', async () => {
      // Matched here, not in SQL: a pattern passed to the database as a parameter silently matches nothing.
      const reads = new RegExp('\\b(' + STORE_TABLES.join('|') + ')\\b');
      const rows = await db.asOwner((pg) =>
        pg.query<{ proname: string; src: string }>(
          `select p.proname, p.prosrc as src from pg_proc p
         where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and p.prosecdef
           and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('storeforge_checkout', p.oid, 'execute')
                or has_function_privilege('anon', p.oid, 'execute'))`,
        ),
      );
      expect(rows.rows.length).toBeGreaterThan(40); // the search really looked at the schema
      const offenders = rows.rows
        .filter((r) => reads.test(r.src))
        .filter(
          (r) =>
            !/store_id|effective_store_id|pinned_store_id|current_store_id|v_store/.test(
              r.src,
            ),
        )
        .map((r) => r.proname)
        .filter((name) => !(name in ALLOWED))
        .sort();
      expect(offenders).toEqual([]);
    });

    it('keeps the allow-list honest: every entry still exists', async () => {
      const names = (
        await db.asOwner((pg) =>
          pg.query<{ proname: string }>(
            `select proname from pg_proc where pronamespace = 'public'::regnamespace`,
          ),
        )
      ).rows.map((r) => r.proname);
      const stale = Object.keys(ALLOWED).filter((n) => !names.includes(n));
      expect(stale).toEqual([]);
    });
  },
);
