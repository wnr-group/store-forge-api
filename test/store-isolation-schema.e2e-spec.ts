import { sql } from 'drizzle-orm';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rowsOf } from '../src/database/database.service.js';

/**
 * Store isolation, phase 1 (migration 0082). The database is first built WITHOUT 0082, filled with data the way the live one is
 * (one tenant with two stores, products and customers), and only then migrated: so the backfill is tested on existing rows.
 */

const SRC = resolve('src/database/migrations');
const MIGRATION = '0082_store_isolation_schema';

type Support = typeof import('./support/pglite.js');
let support: Support;
let db: Awaited<ReturnType<Support['createTestDb']>>;
let dir: string;
const ids = {} as Record<string, string>;

/** The statements of a migration file, the way the Drizzle migrator splits it. */
const statements = (file: string) =>
  readFileSync(file, 'utf8')
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean);

type Query = (
  text: string,
  params?: unknown[],
) => Promise<{ rows: Record<string, unknown>[] }>;
const asOwner = <T>(fn: (q: Query) => Promise<T>) =>
  db.asOwner((pg) => fn((text, params) => pg.query(text, params) as never));

describe('store isolation: schema (migration 0082)', () => {
  beforeAll(async () => {
    // A copy of the migrations without 0082, so the data below exists BEFORE the migration runs.
    dir = mkdtempSync(join(tmpdir(), 'sf-migrations-'));
    cpSync(SRC, dir, { recursive: true });
    // Every later migration (0083, 0084, ...) builds on 0082, so none of them exist yet either. Neither does 0072 (store SEO metadata): it
    // sits after 0088 in the journal and patches the store-isolated get_public_storefront of 0085, which does not exist here.
    for (const file of readdirSync(dir))
      if (/^(008[2-9]|009\d|0072)_.*\.sql$/.test(file)) rmSync(join(dir, file));
    const journalPath = join(dir, 'meta/_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      entries: { tag: string }[];
    };
    journal.entries = journal.entries.filter(
      (e) => !/^(008[2-9]|009\d|0072)_/.test(e.tag),
    );
    writeFileSync(journalPath, JSON.stringify(journal));
    process.env.STOREFORGE_MIGRATIONS_DIR = dir;
    support = await import('./support/pglite.js');
    db = await support.createTestDb();

    const admin = await support.createPlatformAdmin(db);
    ids.alice = await support.createUser(db, 'alice@example.test');
    ids.bob = await support.createUser(db, 'bob@example.test');
    ids.staff = await support.createUser(db, 'staff@example.test');
    const a = await support.provision(db, admin, ids.alice, 'alpha-shop');
    const b = await support.provision(db, admin, ids.bob, 'beta-shop');
    ids.tenantA = a.tenant_id;
    ids.storeA1 = a.store_id; // the oldest store of A
    ids.tenantB = b.tenant_id;
    ids.storeB = b.store_id;
    await asOwner(async (q) => {
      // A second, newer store for tenant A, and a member of A.
      const second = await q(
        `insert into stores (tenant_id, name, slug, subdomain) values ($1, 'Alpha Two', 'alpha-two', '') returning id`,
        [ids.tenantA],
      );
      ids.storeA2 = second.rows[0].id as string;
      await q(
        `insert into memberships (tenant_id, user_id, role, permissions) values ($1, $2, 'staff', '{}'::jsonb)`,
        [ids.tenantA, ids.staff],
      );
      // Business data that exists before the migration.
      await q(
        `insert into products (tenant_id, name, slug) values ($1, 'Mug', 'mug'), ($1, 'Cup', 'cup'), ($2, 'Tea', 'tea')`,
        [ids.tenantA, ids.tenantB],
      );
      await q(
        `insert into customers (tenant_id, email, full_name) values ($1, 'c@a.test', 'Cee A'), ($2, 'c@b.test', 'Cee B')`,
        [ids.tenantA, ids.tenantB],
      );
    });

    // Now migrate.
    await db.asOwner(async (pg) => {
      for (const statement of statements(join(SRC, `${MIGRATION}.sql`)))
        await pg.exec(statement);
    });
  });

  afterAll(async () => {
    await db?.close();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.STOREFORGE_MIGRATIONS_DIR;
  });

  it('puts every existing row in the OLDEST store of its tenant', async () => {
    const rows = await asOwner((q) =>
      q(
        `select 'products' t, tenant_id, store_id from products union all select 'customers', tenant_id, store_id from customers`,
      ),
    );
    for (const r of rows.rows) {
      const expected = r.tenant_id === ids.tenantA ? ids.storeA1 : ids.storeB;
      expect(r.store_id, `${r.t} of ${r.tenant_id}`).toBe(expected);
    }
    expect(rows.rows).toHaveLength(5);
    // The newer store of tenant A starts empty.
    const second = await asOwner((q) =>
      q(`select count(*)::int n from products where store_id = $1`, [
        ids.storeA2,
      ]),
    );
    expect(second.rows[0].n).toBe(0);
  });

  it('gives every store-specific table a NOT NULL store_id tied to its tenant, and the fill trigger', async () => {
    const tables = await asOwner((q) =>
      q(`
        select c.table_name,
               c.is_nullable,
               exists (select 1 from pg_constraint k where k.conrelid = format('public.%I', c.table_name)::regclass
                       and k.contype = 'f' and pg_get_constraintdef(k.oid) like 'FOREIGN KEY (tenant_id, store_id) REFERENCES stores(tenant_id, id)%') as fk,
               exists (select 1 from pg_trigger g where g.tgrelid = format('public.%I', c.table_name)::regclass and g.tgname = c.table_name || '_fill_store') as trg
        from information_schema.columns c
        where c.table_schema = 'public' and c.column_name = 'store_id'
          and c.table_name not in ('store_domains', 'store_members', 'templates', 'template_versions', 'template_assignments',
            'store_pages', 'store_themes', 'store_template_settings', 'store_studio_settings', 'store_studio_rollout',
            'store_studio_rollout_events', 'studio_publishes', 'media_assets', 'reusable_sections', 'product_presentations',
            'product_recommendations', 'product_reviews', 'review_imports', 'attestations', 'change_ledger',
            'draft_discard_audit', 'draft_review_requests', 'web_vitals_daily', 'store_navigation')
        order by 1`),
    );
    const names = tables.rows.map((r) => r.table_name as string);
    for (const expected of [
      'products',
      'orders',
      'customers',
      'discount_codes',
      'tenant_razorpay_config',
      'inventory_adjustments',
      'shipments',
      'payment_transactions',
    ])
      expect(names).toContain(expected);
    const bad = tables.rows
      .filter((r) => r.is_nullable !== 'NO' || !r.fk || !r.trg)
      .map((r) => r.table_name);
    expect(bad).toEqual([]);
  });

  it('fills store_id on insert from the selected store, else from the oldest non-archived store', async () => {
    const q = (text: string, params?: unknown[]) =>
      asOwner((query) => query(text, params));
    await db.asOwner(async (pg) => {
      await pg.query(
        `insert into products (tenant_id, name, slug) values ($1, 'No selection', 'no-selection')`,
        [ids.tenantA],
      );
      await pg.query(`select set_config('app.store_id', $1, false)`, [
        ids.storeA2,
      ]);
      await pg.query(
        `insert into products (tenant_id, name, slug) values ($1, 'Selected', 'selected')`,
        [ids.tenantA],
      );
      await pg.query(`select set_config('app.store_id', '', false)`);
    });
    const rows = await q(
      `select slug, store_id from products where slug in ('no-selection', 'selected') order by slug`,
    );
    expect(rows.rows).toEqual([
      { slug: 'no-selection', store_id: ids.storeA1 },
      { slug: 'selected', store_id: ids.storeA2 },
    ]);
  });

  it("refuses a row that points at another tenant's store, however it is written", async () => {
    const outcome = await db.asOwner(async (pg) => {
      const explicit = await pg
        .query(
          `insert into products (tenant_id, store_id, name, slug) values ($1, $2, 'Smuggled', 'smuggled')`,
          [ids.tenantA, ids.storeB],
        )
        .then(
          () => 'inserted',
          (e: Error) => e.message,
        );
      await pg.query(`select set_config('app.store_id', $1, false)`, [
        ids.storeB,
      ]);
      const selected = await pg
        .query(
          `insert into products (tenant_id, name, slug) values ($1, 'Smuggled 2', 'smuggled-2')`,
          [ids.tenantA],
        )
        .then(
          () => 'inserted',
          (e: Error) => e.message,
        );
      await pg.query(`select set_config('app.store_id', '', false)`);
      const moved = await pg
        .query(
          `update products set store_id = $2 where tenant_id = $1 and slug = 'mug'`,
          [ids.tenantA, ids.storeB],
        )
        .then(
          () => 'updated',
          (e: Error) => e.message,
        );
      return { explicit, selected, moved };
    });
    expect(outcome.explicit).toMatch(/products_store_fk/);
    expect(outcome.selected).toMatch(/products_store_fk/);
    expect(outcome.moved).toMatch(/products_store_fk/);
  });

  it('gives existing members every store the tenant has, and the Owner needs no rows', async () => {
    const rows = await asOwner((q) =>
      q(
        `select user_id, store_id from store_members where tenant_id = $1 order by store_id`,
        [ids.tenantA],
      ),
    );
    expect(rows.rows.map((r) => r.user_id)).toEqual([ids.staff, ids.staff]);
    expect(new Set(rows.rows.map((r) => r.store_id))).toEqual(
      new Set([ids.storeA1, ids.storeA2]),
    );
    const owners = await asOwner((q) =>
      q(`select count(*)::int n from store_members where user_id = $1`, [
        ids.alice,
      ]),
    );
    expect(owners.rows[0].n).toBe(0);
  });

  it('answers has_store_access for the Owner, an assigned member, an unassigned member and a stranger', async () => {
    const access = (user: string, store: string) =>
      support.asUser(
        db,
        user,
        async (tx) =>
          rowsOf<{ ok: boolean }>(
            await tx.execute(
              sql`select public.has_store_access(${store}::uuid) as ok`,
            ),
          )[0].ok,
      );
    expect(await access(ids.alice, ids.storeA1)).toBe(true);
    expect(await access(ids.alice, ids.storeA2)).toBe(true);
    expect(await access(ids.staff, ids.storeA1)).toBe(true);
    expect(await access(ids.bob, ids.storeA1)).toBe(false); // another tenant's Owner
    await asOwner((q) =>
      q(`delete from store_members where user_id = $1 and store_id = $2`, [
        ids.staff,
        ids.storeA2,
      ]),
    );
    expect(await access(ids.staff, ids.storeA2)).toBe(false); // owners assign stores one by one
    expect(await access(ids.staff, ids.storeA1)).toBe(true);
  });

  it('lets only the Owner assign stores to members, and members see only their own tenant', async () => {
    // The failing statement must abort its own transaction, so the outcome is read outside it.
    const insert = (user: string, member: string, store: string) =>
      support
        .asUser(db, user, (tx) =>
          tx.execute(
            sql`insert into store_members (store_id, tenant_id, user_id) values (${store}::uuid, ${ids.tenantA}::uuid, ${member}::uuid)`,
          ),
        )
        .then(
          () => 'ok',
          () => 'refused',
        );
    expect(await insert(ids.staff, ids.staff, ids.storeA2)).toBe('refused'); // a member cannot grant themselves a store
    expect(await insert(ids.bob, ids.staff, ids.storeA2)).toBe('refused'); // nor another tenant's Owner
    expect(await insert(ids.alice, ids.staff, ids.storeA2)).toBe('ok');
    const seen = await support.asUser(
      db,
      ids.bob,
      async (tx) =>
        rowsOf<{ n: number }>(
          await tx.execute(
            sql`select count(*)::int n from store_members where tenant_id = ${ids.tenantA}::uuid`,
          ),
        )[0].n,
    );
    expect(seen).toBe(0);
    // a member of another tenant cannot be given a store
    expect(await insert(ids.alice, ids.bob, ids.storeA1)).toBe('refused');
  });
});
