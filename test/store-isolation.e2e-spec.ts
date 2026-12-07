import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rowsOf } from '../src/database/database.service.js';
import { runWithStoreScope } from '../src/database/store-scope.js';
import { as, createTestApp, type TestApp } from './support/app.js';
import { asUser, createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;

/**
 * Store isolation: two stores of ONE tenant must not see or change each other's business data, however the request is shaped, and a
 * member sees only the stores the Owner gave them. Checked through the API AND directly in the database (RLS), which is what
 * stops a bug or a forged request in the application layer.
 */
describe.skipIf(!migrationsAvailable)('store-level isolation (e2e)', () => {
  let t: TestApp;
  let w: World;
  let alice: Client; // Owner of tenant A
  let bob: Client; // Owner of tenant B
  let writer: Client; // member of A, assigned to store 1 only
  let s1: string; // tenant A, oldest store
  let s2: string; // tenant A, second store
  const ids = {} as Record<string, string>;

  /** A client acting in one store: the same sign-in, a different X-Store-Id. */
  const inStore = (c: Client, store: string | null) => ({
    get: (url: string) =>
      store ? c.get(url).set('X-Store-Id', store) : c.get(url),
    post: (url: string, body?: object) =>
      store ? c.post(url, body).set('X-Store-Id', store) : c.post(url, body),
    patch: (url: string, body?: object) =>
      store ? c.patch(url, body).set('X-Store-Id', store) : c.patch(url, body),
    delete: (url: string) =>
      store ? c.delete(url).set('X-Store-Id', store) : c.delete(url),
  });
  const names = (res: { body: { data: { name: string }[] } }) =>
    res.body.data.map((p) => p.name).sort();
  /** Rows of `table` a session sees. `scope: null` is a session that names no organization and no store. */
  const count = (
    userId: string,
    scope: { tenantId: string; storeId?: string } | null,
    table: string,
  ) =>
    runWithStoreScope(scope ?? { tenantId: '' }, () =>
      asUser(
        t.db,
        userId,
        async (tx) =>
          rowsOf<{ n: number }>(
            await tx.execute(sql.raw(`select count(*)::int n from ${table}`)),
          )[0].n,
      ),
    );

  beforeAll(async () => {
    const db = await createTestDb();
    w = await seedWorld(db);
    t = await createTestApp(db);
    alice = await as(t, w.alice);
    bob = await as(t, w.bob);
    writer = await as(t, w.members.writer, w.tenantA);
    s1 = w.storeA;
    s2 = (await alice.post('/stores', { name: 'Alpha Two' }).expect(201)).body
      .data.id;
    // Same sign-in, different store: each store gets its own products, a customer and a category.
    for (const [store, tag] of [
      [s1, 'One'],
      [s2, 'Two'],
    ] as const) {
      const a = inStore(alice, store);
      ids[`product${tag}`] = (
        await a
          .post('/products', { name: `Product ${tag}`, price: '10' })
          .expect(201)
      ).body.data.id;
      ids[`customer${tag}`] = (
        await a
          .post('/customers', {
            fullName: `Customer ${tag}`,
            email: `c-${tag.toLowerCase()}@a.test`,
          })
          .expect(201)
      ).body.data.id;
      ids[`category${tag}`] = (
        await a.post('/categories', { name: `Category ${tag}` }).expect(201)
      ).body.data.id;
    }
    ids.productB = (
      await bob
        .post('/products', { name: 'Product Bee', price: '10' })
        .expect(201)
    ).body.data.id;
  });

  afterAll(async () => {
    await t?.close();
    await t?.db.close();
  });

  describe('through the API', () => {
    it('shows each store only its own products, customers and categories', async () => {
      expect(
        names(await inStore(alice, s1).get('/products').expect(200)),
      ).toEqual(['Product One']);
      expect(
        names(await inStore(alice, s2).get('/products').expect(200)),
      ).toEqual(['Product Two']);
      const customers = async (store: string) =>
        (
          await inStore(alice, store).get('/customers').expect(200)
        ).body.data.map((c: { fullName: string }) => c.fullName);
      expect(await customers(s1)).toEqual(['Customer One']);
      expect(await customers(s2)).toEqual(['Customer Two']);
      const categories = async (store: string) =>
        (
          await inStore(alice, store).get('/categories').expect(200)
        ).body.data.map((c: { name: string }) => c.name);
      expect(await categories(s1)).toEqual(['Category One']);
      expect(await categories(s2)).toEqual(['Category Two']);
    });

    it('switching store switches the data, and nothing mixes when going back', async () => {
      for (const [store, expected] of [
        [s2, 'Product Two'],
        [s1, 'Product One'],
        [s2, 'Product Two'],
      ] as const)
        expect(
          names(await inStore(alice, store).get('/products').expect(200)),
        ).toEqual([expected]);
    });

    it('a request that names no store is refused, never answered from some default store', async () => {
      const unnamed = await as(t, w.alice, undefined, { store: null });
      for (const url of [
        '/products',
        '/customers',
        '/categories',
        '/orders',
        '/store',
        '/analytics',
      ])
        expect((await unnamed.get(url).expect(400)).body.error.code, url).toBe(
          'STORE_REQUIRED',
        );
      await unnamed
        .post('/products', { name: 'Nowhere', price: '1' })
        .expect(400);
      // organization-wide routes do not belong to one store and need none
      await unnamed.get('/stores').expect(200);
      await unnamed.get('/team/members').expect(200);
      await unnamed.get('/organizations/current').expect(200);
      await unnamed.get('/entitlements').expect(200);
    });

    it("cannot read, change or delete another store's records by id, whatever the verb", async () => {
      const a1 = inStore(alice, s1);
      await a1.get(`/products/${ids.productTwo}`).expect(404);
      await a1
        .patch(`/products/${ids.productTwo}`, { name: 'Hijacked' })
        .expect(404);
      await a1.delete(`/products/${ids.productTwo}`).expect(404);
      await a1.get(`/customers/${ids.customerTwo}`).expect(404);
      await a1
        .patch(`/customers/${ids.customerTwo}`, { fullName: 'Hijacked' })
        .expect(404);
      await a1.delete(`/customers/${ids.customerTwo}`).expect(404);
      await a1.get(`/categories/${ids.categoryTwo}`).expect(404);
      await a1.delete(`/categories/${ids.categoryTwo}`).expect(404);
      // ...and the other store's data is exactly as it was.
      const a2 = inStore(alice, s2);
      expect(
        (await a2.get(`/products/${ids.productTwo}`).expect(200)).body.data
          .name,
      ).toBe('Product Two');
      expect(
        (await a2.get(`/customers/${ids.customerTwo}`).expect(200)).body.data
          .fullName,
      ).toBe('Customer Two');
      await a2.get(`/categories/${ids.categoryTwo}`).expect(200);
    });

    it('a record created while a store is chosen belongs to that store only', async () => {
      const made = (
        await inStore(alice, s2)
          .post('/products', { name: 'Only Two', price: '5' })
          .expect(201)
      ).body.data.id;
      expect(
        names(await inStore(alice, s1).get('/products').expect(200)),
      ).toEqual(['Product One']);
      await inStore(alice, s1).get(`/products/${made}`).expect(404);
      const row = await t.db.asOwner((pg) =>
        pg.query<{ store_id: string }>(
          'select store_id from products where id = $1',
          [made],
        ),
      );
      expect(row.rows[0].store_id).toBe(s2);
    });

    it("a store id that is not the caller's is never used: it is not found, and nothing is written", async () => {
      const before = await t.db.asOwner((pg) =>
        pg.query<{ n: number }>('select count(*)::int n from products'),
      );
      // Owner of tenant B naming tenant A's store.
      expect(
        names(await inStore(bob, s1).get('/products').expect(200)),
      ).toEqual([]);
      await inStore(bob, s1).get(`/products/${ids.productOne}`).expect(404);
      await inStore(bob, s1).get('/store').expect(404);
      const attempt = await inStore(bob, s1).post('/products', {
        name: 'Planted',
        price: '1',
      });
      expect(attempt.status).toBeGreaterThanOrEqual(400);
      await inStore(bob, s1)
        .patch(`/products/${ids.productOne}`, { name: 'Hijacked' })
        .expect(404);
      await inStore(bob, s1).delete(`/products/${ids.productOne}`).expect(404);
      // An unknown store, and a malformed one, behave the same.
      expect(
        names(await inStore(bob, randomUUID()).get('/products').expect(200)),
      ).toEqual([]);
      await inStore(bob, 'not-a-uuid').get('/products').expect(404);
      const after = await t.db.asOwner((pg) =>
        pg.query<{ n: number }>('select count(*)::int n from products'),
      );
      expect(after.rows[0].n).toBe(before.rows[0].n);
      // Tenant B's own data is untouched and still visible to B.
      expect(names(await bob.get('/products').expect(200))).toEqual([
        'Product Bee',
      ]);
      await inStore(alice, s1).get(`/products/${ids.productB}`).expect(404);
    });

    it('a store the Owner archived cannot be worked in', async () => {
      const spare = (
        await alice.post('/stores', { name: 'Spare Store' }).expect(201)
      ).body.data.id;
      await inStore(alice, spare)
        .post('/products', { name: 'Spare Product', price: '1' })
        .expect(201);
      await alice.delete(`/stores/${spare}`).expect(200);
      expect(
        names(await inStore(alice, spare).get('/products').expect(200)),
      ).toEqual([]);
      await inStore(alice, spare).get('/store').expect(404);
    });
  });

  describe('members are limited to the stores they are given', () => {
    it('a member created before the second store sees store 1 only', async () => {
      expect(
        names(await inStore(writer, s1).get('/products').expect(200)),
      ).toEqual(['Product One']);
      // not assigned to store 2: empty, not found, not writable
      expect(
        names(await inStore(writer, s2).get('/products').expect(200)),
      ).toEqual([]);
      await inStore(writer, s2).get(`/products/${ids.productTwo}`).expect(404);
      await inStore(writer, s2).get('/store').expect(404);
      expect(
        (
          await inStore(writer, s2).post('/products', {
            name: 'Sneaky',
            price: '1',
          })
        ).status,
      ).toBeGreaterThanOrEqual(400);
      await inStore(writer, s2)
        .patch(`/products/${ids.productTwo}`, { name: 'Hijacked' })
        .expect(404);
      await inStore(writer, s2)
        .delete(`/products/${ids.productTwo}`)
        .expect(404);
    });

    it('the stores list and a store page show a member only their stores', async () => {
      const list = (await writer.get('/stores').expect(200)).body.data as {
        id: string;
      }[];
      expect(list.map((s) => s.id)).toEqual([s1]);
      await writer.get(`/stores/${s2}`).expect(404);
      await writer.get(`/stores/${s2}/domains`).expect(404);
      expect(
        (
          (await alice.get('/stores').expect(200)).body.data as { id: string }[]
        ).map((s) => s.id),
      ).toContain(s2);
    });

    it('only the Owner decides who works in a store, and only for their own members', async () => {
      await writer
        .put(`/stores/${s2}/members`, { userIds: [w.members.writer] })
        .expect(403);
      await writer.get(`/stores/${s2}/members`).expect(403);
      await bob
        .put(`/stores/${s2}/members`, { userIds: [w.members.writer] })
        .expect(404);
      await alice
        .put(`/stores/${s2}/members`, { userIds: [w.bob] })
        .expect(400); // another organization's Owner
      const list = (await alice.get(`/stores/${s2}/members`).expect(200)).body
        .data as { userId: string; role: string; hasAccess: boolean }[];
      expect(list.find((m) => m.userId === w.alice)).toMatchObject({
        role: 'owner',
        hasAccess: true,
      });
      expect(list.find((m) => m.userId === w.members.writer)?.hasAccess).toBe(
        false,
      );
    });

    it('giving access opens exactly that store, and taking it away closes it again', async () => {
      await alice
        .put(`/stores/${s2}/members`, { userIds: [w.members.writer] })
        .expect(200);
      expect(
        names(await inStore(writer, s2).get('/products').expect(200)),
      ).toEqual(['Only Two', 'Product Two']);
      expect(
        names(await inStore(writer, s1).get('/products').expect(200)),
      ).toEqual(['Product One']); // still never mixed
      await alice.put(`/stores/${s2}/members`, { userIds: [] }).expect(200);
      expect(
        names(await inStore(writer, s2).get('/products').expect(200)),
      ).toEqual([]);
    });

    it('a new team member is given every current store by default, or exactly the stores named', async () => {
      const make = (email: string, extra: object) =>
        alice.post('/team/members', {
          fullName: 'New Member',
          email,
          password: 'Passw0rd!x1',
          permissions: {
            products: 'read',
            orders: 'read',
            customers: 'read',
            settings: 'read',
            design: 'none',
          },
          ...extra,
        });
      const everything = (await make('all@example.test', {}).expect(201)).body
        .data.userId as string;
      const one = (
        await make('one@example.test', { storeIds: [s2] }).expect(201)
      ).body.data.userId as string;
      const rows = await t.db.asOwner((pg) =>
        pg.query<{ user_id: string; store_id: string }>(
          'select user_id, store_id from store_members where user_id = any($1)',
          [[everything, one]],
        ),
      );
      const of = (u: string) =>
        rows.rows.filter((r) => r.user_id === u).map((r) => r.store_id);
      expect(new Set(of(everything))).toEqual(new Set([s1, s2]));
      expect(of(one)).toEqual([s2]);
      await make('foreign@example.test', { storeIds: [w.storeB] }).expect(400);
    });
  });

  describe('directly in the database, bypassing the API', () => {
    it('a session sees only the rows of the store it works in, and none without one', async () => {
      const scope = (storeId?: string) => ({ tenantId: w.tenantA, storeId });
      expect(await count(w.alice, scope(s1), 'products')).toBe(1);
      expect(await count(w.alice, scope(s2), 'products')).toBe(2);
      expect(await count(w.alice, scope(s1), 'customers')).toBe(1);
      expect(await count(w.alice, null, 'products')).toBe(0); // no store chosen and no organization: nothing
      expect(await count(w.bob, scope(s1), 'products')).toBe(0); // another tenant's Owner naming this store
      expect(await count(w.members.writer, scope(s2), 'products')).toBe(0); // a member without access
      expect(await count(w.members.writer, scope(s1), 'products')).toBe(1);
    });

    it('refuses a row for another store, a change to one, and a move between stores', async () => {
      const attempt = (store: string, statement: string) =>
        runWithStoreScope({ tenantId: w.tenantA, storeId: store }, () =>
          asUser(t.db, w.alice, (tx) => tx.execute(sql.raw(statement))),
        ).then(
          (r) => `ok:${rowsOf(r).length}`,
          (e: Error) =>
            `refused:${(e.cause as Error | undefined)?.message ?? e.message}`,
        );
      // working in store 1: a product written for store 2 is refused by the policy
      expect(
        await attempt(
          s1,
          `insert into products (tenant_id, store_id, name, slug) values ('${w.tenantA}', '${s2}', 'Smuggled', 'smuggled') returning id`,
        ),
      ).toMatch(/^refused:.*row-level security/);
      // working in store 1: another store's rows cannot be updated or deleted (they are not visible: nothing matches)
      expect(
        await attempt(
          s1,
          `update products set name = 'X' where id = '${ids.productTwo}' returning id`,
        ),
      ).toBe('ok:0');
      expect(
        await attempt(
          s1,
          `delete from products where id = '${ids.productTwo}' returning id`,
        ),
      ).toBe('ok:0');
      // a row cannot be moved to another store by its own store's session
      expect(
        await attempt(
          s1,
          `update products set store_id = '${s2}' where id = '${ids.productOne}' returning id`,
        ),
      ).toMatch(/^refused:/);
      const stillTwo = await t.db.asOwner((pg) =>
        pg.query<{ n: number }>(
          'select count(*)::int n from products where id = $1 and store_id = $2',
          [ids.productTwo, s2],
        ),
      );
      expect(stillTwo.rows[0].n).toBe(1);
    });

    it('gives nobody a bypass: not even a Platform Admin reads store data through the tables', async () => {
      const scope = { tenantId: w.tenantA, storeId: s1 };
      const asAdmin = await runWithStoreScope(scope, () =>
        asUser(
          t.db,
          w.superAdmin,
          async (tx) =>
            rowsOf<{ n: number }>(
              await tx.execute(sql`select count(*)::int n from products`),
            )[0].n,
        ),
      );
      expect(asAdmin).toBe(0); // the platform area uses its own functions
    });

    it('keeps a child row in the store of its parent', async () => {
      const outcome = await t.db.asOwner((pg) =>
        pg
          .query(
            `insert into product_categories (tenant_id, store_id, product_id, category_id) values ($1, $2, $3, $4)`,
            [w.tenantA, s1, ids.productOne, ids.categoryTwo],
          )
          .then(
            () => 'inserted',
            (e: Error) => e.message,
          ),
      );
      expect(outcome).toMatch(/foreign key constraint/);
    });
  });
});
