import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runWithStoreScope } from '../src/database/store-scope.js';
import { DatabaseService, rowsOf } from '../src/database/database.service.js';
import { as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { registerShopper } from './support/shopper.js';
import { seedWorld, type World } from './support/world.js';

/**
 * Store isolation, the storefront side: two stores of ONE organization sell different products. A shopper of one store must not see,
 * buy, look up or sign in to the other, whatever slug or id they send, and the database itself must refuse it for the checkout role.
 */
describe.skipIf(!migrationsAvailable)(
  'store isolation: storefront and checkout (e2e)',
  () => {
    let t: TestApp;
    let w: World;
    let db: DatabaseService;
    let s1: string; // alpha-shop, the oldest store of tenant A
    let s2: string; // alpha-two
    const shopper: Record<string, string> = {};

    const get = (path: string) =>
      request(t.app.getHttpServer()).get(`/api/v1${path}`);
    const post = (path: string) =>
      request(t.app.getHttpServer()).post(`/api/v1${path}`);
    const order = (slug: string, productSlug: string, key: string) =>
      post(`/public/stores/${slug}/orders`)
        .set('X-Customer-Session', shopper[slug])
        .set('Idempotency-Key', key)
        .send({
          lines: [{ productSlug, quantity: 1 }],
          customer: {
            fullName: 'Asha Rao',
            email: 'asha@example.test',
            phone: '9876543210',
          },
          shippingAddress: {
            fullName: 'Asha Rao',
            phone: '9876543210',
            line1: '12 MG Road',
            city: 'Bengaluru',
            state: 'Karnataka',
            postalCode: '560001',
          },
          paymentMethod: 'cod',
        });
    const n = async (query: string, params: unknown[] = []) =>
      (await t.db.asOwner((pg) => pg.query<{ n: number }>(query, params)))
        .rows[0].n;

    beforeAll(async () => {
      const database = await createTestDb();
      w = await seedWorld(database);
      t = await createTestApp(database);
      db = t.app.get(DatabaseService);
      s1 = w.storeA;
      const alice = await as(t, w.alice);
      s2 = (
        await alice
          .post('/stores', { name: 'Alpha Two', slug: 'alpha-two' })
          .expect(201)
      ).body.data.id;
      await t.db.asOwner(async (pg) => {
        await pg.query(
          `insert into products (tenant_id, store_id, name, slug, price_minor, quantity, status) values
           ($1, $2, 'Mug', 'mug', 25000, 5, 'active'), ($1, $3, 'Cup', 'cup', 12000, 7, 'active')`,
          [w.tenantA, s1, s2],
        );
        // Cash on delivery is switched on for the organization (its settings are still organization-wide; they become per store next).
        await pg.query(
          `insert into tenant_cod_config (tenant_id, store_id, enabled) values ($1, $2, true)`,
          [w.tenantA, s1],
        );
      });
      shopper['alpha-shop'] = await registerShopper(t.app, 'alpha-shop');
      shopper['alpha-two'] = await registerShopper(t.app, 'alpha-two');
    });

    afterAll(async () => {
      await t?.close();
      await t?.db.close();
    });

    describe('browsing', () => {
      it('shows each storefront only its own products', async () => {
        const names = async (slug: string) =>
          (
            (await get(`/public/storefronts/${slug}`).expect(200)).body.data
              .products as { name: string }[]
          ).map((p) => p.name);
        expect(await names('alpha-shop')).toEqual(['Mug']);
        expect(await names('alpha-two')).toEqual(['Cup']);
      });

      it("does not serve another store's product under this store's address", async () => {
        await get('/public/storefronts/alpha-shop/products/mug').expect(200);
        await get('/public/storefronts/alpha-shop/products/cup').expect(404);
        await get('/public/storefronts/alpha-two/products/cup').expect(200);
        await get('/public/storefronts/alpha-two/products/mug').expect(404);
      });

      it('keeps collections and reviews of one store out of the other', async () => {
        await t.db.asOwner(async (pg) => {
          await pg.query(
            `insert into collections (tenant_id, store_id, name, slug, status) values ($1, $2, 'Sale', 'sale', 'active'), ($1, $3, 'Gifts', 'gifts', 'active')`,
            [w.tenantA, s1, s2],
          );
        });
        const collections = async (slug: string) =>
          (
            (await get(`/public/storefronts/${slug}/collections`).expect(200))
              .body.data as { slug: string }[]
          ).map((c) => c.slug);
        expect(await collections('alpha-shop')).toEqual(['sale']);
        expect(await collections('alpha-two')).toEqual(['gifts']);
        await get('/public/storefronts/alpha-shop/collections/gifts').expect(
          404,
        );
        await get('/public/storefronts/alpha-two/collections/sale').expect(404);
      });

      it('keeps the categories of one store out of the other', async () => {
        await t.db.asOwner(async (pg) => {
          await pg.query(
            `insert into categories (tenant_id, store_id, name, slug) values ($1, $2, 'Kitchen', 'kitchen'), ($1, $3, 'Tableware', 'tableware')`,
            [w.tenantA, s1, s2],
          );
          await pg.query(
            `insert into product_categories (tenant_id, store_id, product_id, category_id)
             select p.tenant_id, p.store_id, p.id, c.id from products p
             join categories c on c.store_id = p.store_id
             where p.slug in ('mug', 'cup') and c.slug in ('kitchen', 'tableware')`,
          );
        });
        const categories = async (slug: string) =>
          (
            (await get(`/public/storefronts/${slug}/categories`).expect(200))
              .body.data as { slug: string }[]
          ).map((c) => c.slug);
        expect(await categories('alpha-shop')).toEqual(['kitchen']);
        expect(await categories('alpha-two')).toEqual(['tableware']);
        const products = async (slug: string, category: string) =>
          (
            (
              await get(
                `/public/storefronts/${slug}/categories/${category}`,
              ).expect(200)
            ).body.data.products as { name: string }[]
          ).map((p) => p.name);
        expect(await products('alpha-shop', 'kitchen')).toEqual(['Mug']);
        await get('/public/storefronts/alpha-shop/categories/tableware').expect(
          404,
        );
        await get('/public/storefronts/alpha-two/categories/kitchen').expect(
          404,
        );
      });
    });

    describe('buying', () => {
      it('takes an order for a product of this store, and books it in this store', async () => {
        const res = await order('alpha-shop', 'mug', 'iso-key-000001').expect(
          201,
        );
        expect(res.body.data.orderNumber).toBeGreaterThan(0);
        const row = await t.db.asOwner((pg) =>
          pg.query<{ store_id: string; tenant_id: string }>(
            `select store_id, tenant_id from orders`,
          ),
        );
        expect(row.rows).toEqual([{ store_id: s1, tenant_id: w.tenantA }]);
        const items = await n(
          `select count(*)::int n from order_items where store_id = $1`,
          [s1],
        );
        expect(items).toBe(1);
      });

      it('refuses a product of another store of the same organization, and leaves its stock alone', async () => {
        const before = await n(
          `select quantity::int n from products where slug = 'cup'`,
        );
        const res = await order('alpha-shop', 'cup', 'iso-key-000002');
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect(
          await n(`select quantity::int n from products where slug = 'cup'`),
        ).toBe(before);
        expect(await n(`select count(*)::int n from orders`)).toBe(1); // still only the first order
        const reverse = await order('alpha-two', 'mug', 'iso-key-000003');
        expect(reverse.status).toBeGreaterThanOrEqual(400);
        expect(reverse.status).toBeLessThan(500);
        expect(
          await n(`select quantity::int n from products where slug = 'mug'`),
        ).toBe(4); // only the real order took stock
      });

      it("cannot look an order up through another store's address", async () => {
        const placed = (
          await t.db.asOwner((pg) =>
            pg.query<{ order_number: number }>(
              `select order_number from orders limit 1`,
            ),
          )
        ).rows[0];
        await get(`/public/stores/alpha-shop/orders/${placed.order_number}`)
          .set('X-Order-Token', 'x')
          .expect(404);
        await get(`/public/stores/alpha-two/orders/${placed.order_number}`)
          .set('X-Order-Token', 'x')
          .expect(404);
      });

      it("a shopper's sign-in is good in their own store only", async () => {
        const mine = await get('/public/stores/alpha-shop/account/me').set(
          'X-Customer-Session',
          shopper['alpha-shop'],
        );
        expect(mine.status).toBe(200);
        const elsewhere = await get('/public/stores/alpha-two/account/me').set(
          'X-Customer-Session',
          shopper['alpha-shop'],
        );
        expect(elsewhere.status).toBe(401);
        // and each store has its own customer record
        expect(
          await n(
            `select count(*)::int n from customer_accounts where store_id = $1`,
            [s1],
          ),
        ).toBe(1);
        expect(
          await n(
            `select count(*)::int n from customer_accounts where store_id = $1`,
            [s2],
          ),
        ).toBe(1);
      });
    });

    describe('in the database: the checkout role', () => {
      const count = (
        scope: string | { tenantId: string; storeId?: string },
        table: string,
      ) =>
        db.withCheckout(
          scope,
          async (tx) =>
            rowsOf<{ n: number }>(
              await tx.execute(sql.raw(`select count(*)::int n from ${table}`)),
            )[0].n,
        );

      it('sees only the store it is pinned to', async () => {
        expect(
          await count({ tenantId: w.tenantA, storeId: s1 }, 'products'),
        ).toBe(1);
        expect(
          await count({ tenantId: w.tenantA, storeId: s2 }, 'products'),
        ).toBe(1);
        expect(
          await count({ tenantId: w.tenantA, storeId: s1 }, 'orders'),
        ).toBe(1);
        expect(
          await count({ tenantId: w.tenantA, storeId: s2 }, 'orders'),
        ).toBe(0);
        expect(
          await count(
            { tenantId: w.tenantA, storeId: s2 },
            'customer_accounts',
          ),
        ).toBe(1);
      });

      it("sees nothing when the pin is another organization's store, or not a store", async () => {
        expect(
          await count({ tenantId: w.tenantA, storeId: w.storeB }, 'products'),
        ).toBe(0);
        expect(
          await count({ tenantId: w.tenantB, storeId: s1 }, 'products'),
        ).toBe(0);
        expect(
          await count(
            {
              tenantId: w.tenantA,
              storeId: '11111111-1111-4111-8111-111111111111',
            },
            'products',
          ),
        ).toBe(0);
      });

      it('still works across the organization for jobs and webhooks that name no store, but never across organizations', async () => {
        // (the empty scope stops the test database from naming a default store for a bare tenant id)
        const tenantWide = (tenant: string) =>
          runWithStoreScope({ tenantId: '' }, () => count(tenant, 'products'));
        expect(await tenantWide(w.tenantA)).toBe(2);
        expect(await tenantWide(w.tenantB)).toBe(0);
      });

      it('cannot write into another store, or move a row there', async () => {
        const attempt = (
          scope: { tenantId: string; storeId: string },
          statement: string,
        ) =>
          db
            .withCheckout(scope, (tx) => tx.execute(sql.raw(statement)))
            .then(
              (r) => `ok:${rowsOf(r).length}`,
              (e: Error) =>
                `refused:${(e.cause as Error | undefined)?.message ?? e.message}`,
            );
        const pinned = { tenantId: w.tenantA, storeId: s1 };
        expect(
          await attempt(
            pinned,
            `insert into customers (tenant_id, store_id, email, full_name) values ('${w.tenantA}', '${s2}', 'x@y.test', 'X') returning id`,
          ),
        ).toMatch(/^refused:.*row-level security/);
        // Either the role has no such right at all (permission denied), or the other store's row is simply not visible to it: both mean the
        // row cannot change. What matters is that the row is untouched.
        for (const statement of [
          `update products set name = 'Hijacked' where slug = 'cup' returning id`,
          `delete from products where slug = 'cup' returning id`,
        ])
          expect(await attempt(pinned, statement)).toMatch(/^(ok:0|refused:)/);
        expect(
          await n(
            `select count(*)::int n from products where name = 'Cup' and store_id = $1`,
            [s2],
          ),
        ).toBe(1);
      });
    });
  },
);
