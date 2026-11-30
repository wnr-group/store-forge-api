import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type Assigned = {
  id: string;
  name: string;
  isPrimary: boolean;
  isActive: boolean;
  pathLabel: string;
  path: { id: string; name: string; slug: string }[];
};

/** Product-category assignments: list, set, add, remove, bulk; the main category; the legacy single-category field. */
describe.skipIf(!migrationsAvailable)('product categories (e2e)', () => {
  let t: TestApp;
  let w: World;
  let alice: Client;
  let bob: Client;
  let reader: Client;
  let nobody: Client;

  beforeAll(async () => {
    const db = await createTestDb();
    w = await seedWorld(db);
    t = await createTestApp(db);
    alice = await as(t, w.alice);
    bob = await as(t, w.bob);
    reader = await as(t, w.members.reader, w.tenantA);
    nobody = await as(t, w.members.nothing, w.tenantA);
  });
  afterAll(async () => {
    await t?.close();
    await t?.db.close();
  });

  /** The rule behind everything: a main category is always one of the product's assigned categories. */
  afterEach(async () => {
    const r = await t.db.asOwner((pg) =>
      pg.query<{ n: number }>(
        `select count(*)::int as n from products p
         where p.category_id is not null
           and not exists (select 1 from product_categories pc
                           where pc.product_id = p.id and pc.category_id = p.category_id)`,
      ),
    );
    expect(r.rows[0].n).toBe(0);
  });

  let seq = 0;
  const cat = async (
    name: string,
    parentId: string | null = null,
    client: Client = alice,
  ) =>
    (await client.post('/categories', { name, parentId }).expect(201)).body.data
      .id as string;
  const prod = async (extra: object = {}, client: Client = alice) =>
    (
      await client
        .post('/products', { name: `Item ${++seq}`, price: '10', ...extra })
        .expect(201)
    ).body.data.id as string;

  const list = async (productId: string, client: Client = alice) =>
    (await client.get(`/products/${productId}/categories`).expect(200)).body
      .data as Assigned[];
  const ids = (a: Assigned[]) => a.map((c) => c.id);
  const primaryId = (a: Assigned[]) => a.find((c) => c.isPrimary)?.id ?? null;
  const detailCategory = async (productId: string) =>
    (await alice.get(`/products/${productId}`).expect(200)).body.data
      .categoryId as string | null;

  const put = (p: string, body: object, client: Client = alice) =>
    client.put(`/products/${p}/categories`, body);
  const add = (p: string, body: object, client: Client = alice) =>
    client.post(`/products/${p}/categories`, body);
  const remove = (p: string, c: string, client: Client = alice) =>
    client.delete(`/products/${p}/categories/${c}`);
  const bulk = (body: object, client: Client = alice) =>
    client.post('/products/bulk-categories', body);

  describe('reading', () => {
    it('is empty for a new product and shows complete paths with the main category first', async () => {
      const electronics = await cat('Electronics');
      const mobiles = await cat('Mobiles', electronics);
      const android = await cat('Android', mobiles);
      const p = await prod();
      expect(await list(p)).toEqual([]);
      await put(p, {
        categoryIds: [electronics, mobiles, android],
        primaryCategoryId: android,
      }).expect(200);
      const got = await list(p);
      expect(got.map((c) => c.pathLabel)).toEqual([
        'Electronics › Mobiles › Android',
        'Electronics',
        'Electronics › Mobiles',
      ]);
      expect(got[0]).toMatchObject({ id: android, isPrimary: true });
      expect(got[0].path.map((x) => x.name)).toEqual([
        'Electronics',
        'Mobiles',
        'Android',
      ]);
      expect(got[0].path[2].id).toBe(android);
      expect(got.filter((c) => c.isPrimary)).toHaveLength(1);
      expect(await detailCategory(p)).toBe(android);
    });

    it('returns 404 for an unknown product and for a product of another organization', async () => {
      const p = await prod();
      const res = await alice
        .get(`/products/${randomUUID()}/categories`)
        .expect(404);
      expect(res.body.error.code).toBe('PRODUCT_NOT_FOUND');
      await bob.get(`/products/${p}/categories`).expect(404);
      await alice.get('/products/nope/categories').expect(400);
    });
  });

  describe('setting (PUT)', () => {
    it('puts a product in three categories and chooses the main one', async () => {
      const [a, b, c] = [
        await cat('Set A'),
        await cat('Set B'),
        await cat('Set C'),
      ];
      const p = await prod();
      const res = await put(p, {
        categoryIds: [a, b, c],
        primaryCategoryId: b,
      }).expect(200);
      expect((res.body.data as Assigned[]).map((x) => x.name)).toEqual([
        'Set B',
        'Set A',
        'Set C',
      ]);
      expect(await detailCategory(p)).toBe(b);
    });

    it('replaces the whole set: other categories are removed and a new main category is chosen', async () => {
      const [a, b, c] = [
        await cat('Rep A'),
        await cat('Rep B'),
        await cat('Rep C'),
      ];
      const p = await prod();
      await put(p, { categoryIds: [a, b], primaryCategoryId: a }).expect(200);
      const after = (await put(p, { categoryIds: [c, b] }).expect(200)).body
        .data as Assigned[];
      expect(ids(after).sort()).toEqual([b, c].sort());
      // The old main category (a) is gone, so the first category of the request is the new main one.
      expect(primaryId(after)).toBe(c);
      expect(await detailCategory(p)).toBe(c);
    });

    it('keeps the current main category when it is still in the new list', async () => {
      const [a, b] = [await cat('Keep A'), await cat('Keep B')];
      const p = await prod();
      await put(p, { categoryIds: [a, b], primaryCategoryId: a }).expect(200);
      const after = (await put(p, { categoryIds: [b, a] }).expect(200)).body
        .data as Assigned[];
      expect(primaryId(after)).toBe(a);
    });

    it('treats primaryCategoryId null like leaving it out', async () => {
      const [a, b] = [await cat('Null A'), await cat('Null B')];
      const p = await prod();
      const res = (
        await put(p, { categoryIds: [b, a], primaryCategoryId: null }).expect(
          200,
        )
      ).body.data as Assigned[];
      expect(primaryId(res)).toBe(b);
    });

    it('removes everything with an empty list and clears the main category', async () => {
      const a = await cat('Clear A');
      const p = await prod();
      await put(p, { categoryIds: [a] }).expect(200);
      const res = (await put(p, { categoryIds: [] }).expect(200)).body.data;
      expect(res).toEqual([]);
      expect(await detailCategory(p)).toBeNull();
    });

    it('ignores repeated ids', async () => {
      const a = await cat('Twice A');
      const p = await prod();
      const res = (await put(p, { categoryIds: [a, a, a] }).expect(200)).body
        .data as Assigned[];
      expect(res).toHaveLength(1);
    });

    it('rejects a main category that is not in the list, and changes nothing', async () => {
      const [a, b] = [await cat('Pri A'), await cat('Pri B')];
      const p = await prod();
      await put(p, { categoryIds: [a] }).expect(200);
      const res = await put(p, {
        categoryIds: [a],
        primaryCategoryId: b,
      }).expect(400);
      expect(res.body.error.code).toBe('PRIMARY_CATEGORY_NOT_ASSIGNED');
      expect(ids(await list(p))).toEqual([a]);
    });

    it('rejects an unknown category and a category of another organization, and changes nothing', async () => {
      const a = await cat('Own A');
      const foreign = await cat('Foreign', null, bob);
      const p = await prod();
      await put(p, { categoryIds: [a] }).expect(200);
      for (const bad of [randomUUID(), foreign]) {
        const res = await put(p, { categoryIds: [a, bad] }).expect(400);
        expect(res.body.error.code).toBe('CATEGORY_NOT_FOUND');
      }
      expect(ids(await list(p))).toEqual([a]);
    });

    it('validates the body', async () => {
      const p = await prod();
      await put(p, {}).expect(400);
      await put(p, { categoryIds: 'x' }).expect(400);
      await put(p, { categoryIds: ['nope'] }).expect(400);
      await put(p, { categoryIds: [], primaryCategoryId: 'nope' }).expect(400);
      await put(p, {
        categoryIds: Array.from({ length: 51 }, () => randomUUID()),
      }).expect(400);
      await put(p, { categoryIds: [], extra: 1 }).expect(400);
    });

    it('returns 404 for an unknown product', async () => {
      await put(randomUUID(), { categoryIds: [] }).expect(404);
    });
  });

  describe('adding (POST)', () => {
    it('adds categories and keeps the ones the product already has; repeating it changes nothing', async () => {
      const [a, b, c] = [
        await cat('Add A'),
        await cat('Add B'),
        await cat('Add C'),
      ];
      const p = await prod();
      const first = await add(p, { categoryIds: [a, b] }).expect(201);
      expect(ids(first.body.data).sort()).toEqual([a, b].sort());
      // A product without a main category gets the first category of the list.
      expect(primaryId(first.body.data)).toBe(a);
      const second = (await add(p, { categoryIds: [c, a] }).expect(201)).body
        .data as Assigned[];
      expect(ids(second).sort()).toEqual([a, b, c].sort());
      expect(primaryId(second)).toBe(a);
      const again = (await add(p, { categoryIds: [c, a] }).expect(201)).body
        .data as Assigned[];
      expect(ids(again).sort()).toEqual([a, b, c].sort());
    });

    it('can make one of the categories the main one', async () => {
      const [a, b] = [await cat('AddPri A'), await cat('AddPri B')];
      const p = await prod();
      await add(p, { categoryIds: [a] }).expect(201);
      const res = (
        await add(p, { categoryIds: [b], primaryCategoryId: b }).expect(201)
      ).body.data as Assigned[];
      expect(primaryId(res)).toBe(b);
      expect(await detailCategory(p)).toBe(b);
      await add(p, {
        categoryIds: [a],
        primaryCategoryId: randomUUID(),
      }).expect(400);
    });

    it('rejects an empty list, unknown categories and unknown products', async () => {
      const p = await prod();
      await add(p, { categoryIds: [] }).expect(400);
      const res = await add(p, { categoryIds: [randomUUID()] }).expect(400);
      expect(res.body.error.code).toBe('CATEGORY_NOT_FOUND');
      await add(randomUUID(), {
        categoryIds: [await cat('Orphan Add')],
      }).expect(404);
    });

    it('lets two requests at once both succeed and keeps both categories', async () => {
      const [a, b] = [await cat('Par A'), await cat('Par B')];
      const p = await prod();
      const [r1, r2] = await Promise.all([
        add(p, { categoryIds: [a] }),
        add(p, { categoryIds: [b] }),
      ]);
      expect([r1.status, r2.status]).toEqual([201, 201]);
      const final = await list(p);
      expect(ids(final).sort()).toEqual([a, b].sort());
      expect(final.filter((c) => c.isPrimary)).toHaveLength(1);
    });
  });

  describe('removing (DELETE)', () => {
    it('removes one category and answers with the rest', async () => {
      const [a, b] = [await cat('Del A'), await cat('Del B')];
      const p = await prod();
      await put(p, { categoryIds: [a, b], primaryCategoryId: a }).expect(200);
      const res = (await remove(p, b).expect(200)).body.data as Assigned[];
      expect(ids(res)).toEqual([a]);
      await alice.get(`/categories/${b}`).expect(200);
    });

    it('chooses the oldest remaining category as the main one when the main one is removed', async () => {
      const [a, b, c] = [
        await cat('Old A'),
        await cat('Old B'),
        await cat('Old C'),
      ];
      const p = await prod();
      await add(p, { categoryIds: [a] }).expect(201);
      await add(p, { categoryIds: [b] }).expect(201);
      await add(p, { categoryIds: [c] }).expect(201);
      expect(primaryId(await list(p))).toBe(a);
      const res = (await remove(p, a).expect(200)).body.data as Assigned[];
      expect(primaryId(res)).toBe(b);
      expect(await detailCategory(p)).toBe(b);
    });

    it('leaves the product without a main category when its last category is removed', async () => {
      const a = await cat('Last A');
      const p = await prod();
      await put(p, { categoryIds: [a] }).expect(200);
      expect((await remove(p, a).expect(200)).body.data).toEqual([]);
      expect(await detailCategory(p)).toBeNull();
    });

    it('is safe to repeat: removing a category the product is not in succeeds and changes nothing', async () => {
      const [a, b] = [await cat('Rep Del A'), await cat('Rep Del B')];
      const p = await prod();
      await put(p, { categoryIds: [a] }).expect(200);
      const res = (await remove(p, b).expect(200)).body.data as Assigned[];
      expect(ids(res)).toEqual([a]);
      await remove(p, randomUUID()).expect(200);
      await remove(p, a).expect(200);
      await remove(p, a).expect(200);
    });

    it('returns 404 for an unknown product or one of another organization, and 400 for bad ids', async () => {
      const a = await cat('Del Iso');
      const p = await prod();
      await remove(randomUUID(), a).expect(404);
      await remove(p, a, bob).expect(404);
      await remove(p, 'nope').expect(400);
    });
  });

  describe('bulk', () => {
    it('adds by default: every product is put in the categories and keeps its other ones', async () => {
      const [a, b, x] = [
        await cat('Bulk A'),
        await cat('Bulk B'),
        await cat('Bulk X'),
      ];
      const p1 = await prod();
      const p2 = await prod();
      const p3 = await prod({ categoryId: x });
      const res = await bulk({
        productIds: [p1, p2, p3],
        categoryIds: [a, b],
      }).expect(200);
      expect(res.body.data).toEqual({
        mode: 'add',
        matchedProducts: 3,
        updatedProducts: 3,
        assignmentsAdded: 6,
        assignmentsRemoved: 0,
      });
      expect(ids(await list(p1)).sort()).toEqual([a, b].sort());
      // A product without a main category gets the first category of the request, one that has one keeps it.
      expect(primaryId(await list(p1))).toBe(a);
      expect(ids(await list(p3)).sort()).toEqual([a, b, x].sort());
      expect(primaryId(await list(p3))).toBe(x);
    });

    it('replaces when asked: the categories become the only ones, and a lost main category is re-chosen', async () => {
      const [a, b, c] = [
        await cat('BR A'),
        await cat('BR B'),
        await cat('BR C'),
      ];
      const p1 = await prod({ categoryId: c });
      const p2 = await prod();
      await add(p2, { categoryIds: [a, c] }).expect(201);
      const res = await bulk({
        productIds: [p1, p2],
        categoryIds: [b, a],
        mode: 'replace',
      }).expect(200);
      expect(res.body.data).toMatchObject({
        mode: 'replace',
        matchedProducts: 2,
        updatedProducts: 2,
        assignmentsAdded: 3,
        assignmentsRemoved: 2,
      });
      expect(ids(await list(p1)).sort()).toEqual([a, b].sort());
      expect(primaryId(await list(p1))).toBe(b);
      expect(ids(await list(p2)).sort()).toEqual([a, b].sort());
      // p2 kept its main category a (still assigned).
      expect(primaryId(await list(p2))).toBe(a);
    });

    it('is safe to repeat', async () => {
      const a = await cat('BI A');
      const p = await prod();
      await bulk({ productIds: [p], categoryIds: [a] }).expect(200);
      const again = await bulk({ productIds: [p], categoryIds: [a] }).expect(
        200,
      );
      expect(again.body.data).toMatchObject({
        updatedProducts: 0,
        assignmentsAdded: 0,
        assignmentsRemoved: 0,
      });
    });

    it('ignores repeated ids', async () => {
      const a = await cat('BD A');
      const p = await prod();
      const res = await bulk({
        productIds: [p, p],
        categoryIds: [a, a],
      }).expect(200);
      expect(res.body.data).toMatchObject({
        matchedProducts: 1,
        assignmentsAdded: 1,
      });
    });

    it('validates the mode, the lists and their sizes', async () => {
      const a = await cat('BV A');
      const p = await prod();
      // "remove" is a mode now; anything else is refused.
      await bulk({ productIds: [p], categoryIds: [a], mode: 'move' }).expect(
        400,
      );
      await bulk({ productIds: [p], categoryIds: [a], mode: 'REPLACE' }).expect(
        400,
      );
      await bulk({ productIds: [], categoryIds: [a] }).expect(400);
      await bulk({ productIds: [p], categoryIds: [] }).expect(400);
      await bulk({ productIds: [p], categoryIds: [], mode: 'replace' }).expect(
        400,
      );
      await bulk({ productIds: [p] }).expect(400);
      await bulk({
        productIds: Array.from({ length: 101 }, () => randomUUID()),
        categoryIds: [a],
      }).expect(400);
      await bulk({
        productIds: [p],
        categoryIds: Array.from({ length: 51 }, () => randomUUID()),
      }).expect(400);
      await bulk({ productIds: ['nope'], categoryIds: [a] }).expect(400);
    });

    it('is all or nothing: one unknown product or category rejects the whole request', async () => {
      const [a, b] = [await cat('Atomic A'), await cat('Atomic B')];
      const mine = await prod();
      const theirs = await prod({}, bob);
      const noProduct = await bulk({
        productIds: [mine, theirs],
        categoryIds: [a],
      }).expect(400);
      expect(noProduct.body.error.code).toBe('PRODUCT_NOT_FOUND');
      await bulk({ productIds: [mine, randomUUID()], categoryIds: [a] }).expect(
        400,
      );
      const noCategory = await bulk({
        productIds: [mine],
        categoryIds: [a, randomUUID()],
        mode: 'replace',
      }).expect(400);
      expect(noCategory.body.error.code).toBe('CATEGORY_NOT_FOUND');
      expect(await list(mine)).toEqual([]);
      expect(ids(await list(theirs, bob))).toEqual([]);
      expect(b).toBeTruthy();
    });
  });

  describe('the legacy categoryId of POST and PATCH /products', () => {
    it('creates the assignment with the product and makes it the main category', async () => {
      const a = await cat('Legacy New');
      const p = await prod({ categoryId: a });
      const got = await list(p);
      expect(ids(got)).toEqual([a]);
      expect(got[0].isPrimary).toBe(true);
    });

    it('replaces the previous main assignment and keeps the other assignments', async () => {
      const [x, y, z] = [
        await cat('Leg X'),
        await cat('Leg Y'),
        await cat('Leg Z'),
      ];
      const p = await prod({ categoryId: x });
      await add(p, { categoryIds: [z] }).expect(201);
      await alice.patch(`/products/${p}`, { categoryId: y }).expect(200);
      const got = await list(p);
      expect(ids(got).sort()).toEqual([y, z].sort());
      expect(primaryId(got)).toBe(y);
      expect(await detailCategory(p)).toBe(y);
    });

    it('moves a single-category product to another category', async () => {
      const [x, y] = [await cat('Single X'), await cat('Single Y')];
      const p = await prod({ categoryId: x });
      await alice.patch(`/products/${p}`, { categoryId: y }).expect(200);
      expect(ids(await list(p))).toEqual([y]);
    });

    it('clears the main category with null, and another assigned category takes over if there is one', async () => {
      const [x, z] = [await cat('Null X'), await cat('Null Z')];
      const only = await prod({ categoryId: x });
      await alice.patch(`/products/${only}`, { categoryId: null }).expect(200);
      expect(await list(only)).toEqual([]);
      expect(await detailCategory(only)).toBeNull();

      const several = await prod({ categoryId: x });
      await add(several, { categoryIds: [z] }).expect(201);
      await alice
        .patch(`/products/${several}`, { categoryId: null })
        .expect(200);
      expect(ids(await list(several))).toEqual([z]);
      expect(await detailCategory(several)).toBe(z);
    });

    it('does not touch the assignments when the category is not part of the update', async () => {
      const [x, z] = [await cat('Keep X'), await cat('Keep Z')];
      const p = await prod({ categoryId: x });
      await add(p, { categoryIds: [z] }).expect(201);
      await alice.patch(`/products/${p}`, { name: 'Renamed' }).expect(200);
      await alice.patch(`/products/${p}`, { categoryId: x }).expect(200);
      expect(ids(await list(p)).sort()).toEqual([x, z].sort());
    });

    it('rejects an unknown category and changes nothing', async () => {
      const x = await cat('Rej X');
      const p = await prod({ categoryId: x });
      await alice
        .patch(`/products/${p}`, { categoryId: randomUUID() })
        .expect(400);
      await alice
        .post('/products', {
          name: 'Bad',
          price: '1',
          categoryId: randomUUID(),
        })
        .expect(400);
      expect(ids(await list(p))).toEqual([x]);
    });

    it('copies the categories to a duplicated product', async () => {
      const [x, z] = [await cat('Dup X'), await cat('Dup Z')];
      const p = await prod({ categoryId: x });
      await add(p, { categoryIds: [z] }).expect(201);
      const copy = (await alice.post(`/products/${p}/duplicate`).expect(201))
        .body.data.id as string;
      const got = await list(copy);
      expect(ids(got).sort()).toEqual([x, z].sort());
      expect(primaryId(got)).toBe(x);
    });

    it('assigns the category of every imported product', async () => {
      const a = await alice
        .post('/categories', { name: 'Imp Cat' })
        .expect(201);
      const res = await alice
        .post('/products/import', {
          rows: [
            { row: 2, name: 'Imported Cat A', price: '5', category: 'Imp Cat' },
            { row: 3, name: 'Imported Cat B', price: '5', category: 'Imp Cat' },
          ],
        })
        .expect(201);
      expect(res.body.data.count).toBe(2);
      const found = (
        await alice.get('/products?search=Imported%20Cat').expect(200)
      ).body.data as { id: string }[];
      expect(found).toHaveLength(2);
      for (const f of found)
        expect(ids(await list(f.id))).toEqual([a.body.data.id]);
    });

    it('removes the assignments with a deleted product', async () => {
      const a = await cat('Gone A');
      const p = await prod({ categoryId: a });
      await alice.delete(`/products/${p}`).expect(200);
      const rows = await t.db.asOwner((pg) =>
        pg.query('select 1 from product_categories where product_id = $1', [p]),
      );
      expect(rows.rows).toHaveLength(0);
      await alice.get(`/categories/${a}`).expect(200);
    });
  });

  describe('counts, filters and category deletion', () => {
    it('counts every assigned product in the category, not only those with it as their main one', async () => {
      const [a, b] = [await cat('Cnt A'), await cat('Cnt B')];
      const p1 = await prod({ categoryId: a });
      const p2 = await prod();
      await put(p2, { categoryIds: [a, b], primaryCategoryId: b }).expect(200);
      expect(
        (await alice.get(`/categories/${a}`).expect(200)).body.data
          .productCount,
      ).toBe(2);
      expect(
        (await alice.get(`/categories/${b}`).expect(200)).body.data
          .productCount,
      ).toBe(1);
      const tree = (await alice.get(`/categories/tree?rootId=${a}`).expect(200))
        .body.data as { productCount: number }[];
      expect(tree[0].productCount).toBe(2);
      expect(p1).toBeTruthy();
    });

    it('filters the product list by any assigned category, and "none" means no category at all', async () => {
      const [a, b] = [await cat('Flt A'), await cat('Flt B')];
      const both = await prod({ name: 'Flt Both', categoryId: a });
      await add(both, { categoryIds: [b] }).expect(201);
      const none = await prod({ name: 'Flt None' });
      const names = async (q: string) =>
        (
          (await alice.get(`/products?search=Flt&${q}`).expect(200)).body
            .data as {
            name: string;
          }[]
        ).map((p) => p.name);
      expect(await names(`category=${a}`)).toEqual(['Flt Both']);
      expect(await names(`category=${b}`)).toEqual(['Flt Both']);
      expect(await names('category=none')).toEqual(['Flt None']);
      expect((await names('category=all')).sort()).toEqual([
        'Flt Both',
        'Flt None',
      ]);
      expect(none).toBeTruthy();
    });

    it('blocks deleting a category that has assigned products, and allows it after they are removed', async () => {
      const a = await cat('Block A');
      const p = await prod();
      await add(p, { categoryIds: [a] }).expect(201);
      const res = await alice.delete(`/categories/${a}`).expect(409);
      expect(res.body.error).toMatchObject({
        code: 'CATEGORY_HAS_DEPENDENCIES',
        details: { children: 0, products: 1 },
      });
      await remove(p, a).expect(200);
      await alice.delete(`/categories/${a}`).expect(200);
    });
  });

  describe('bulk remove', () => {
    it('takes every product out of the given categories and keeps its others', async () => {
      const [a, b, c] = [
        await cat('BRm A'),
        await cat('BRm B'),
        await cat('BRm C'),
      ];
      const p1 = await prod();
      const p2 = await prod();
      await put(p1, { categoryIds: [a, b, c], primaryCategoryId: c }).expect(
        200,
      );
      await put(p2, { categoryIds: [a, b], primaryCategoryId: b }).expect(200);
      const res = await bulk({
        productIds: [p1, p2],
        categoryIds: [a, b],
        mode: 'remove',
      }).expect(200);
      expect(res.body.data).toEqual({
        mode: 'remove',
        matchedProducts: 2,
        updatedProducts: 2,
        assignmentsAdded: 0,
        assignmentsRemoved: 4,
      });
      // p1 keeps C (its main category); p2 had only A and B, so nothing is left.
      expect(ids(await list(p1))).toEqual([c]);
      expect(primaryId(await list(p1))).toBe(c);
      expect(await list(p2)).toEqual([]);
      expect(await detailCategory(p2)).toBeNull();
    });

    it('picks the oldest remaining category as the main one when the main one is removed', async () => {
      const [a, b, c] = [
        await cat('BRm Old A'),
        await cat('BRm Old B'),
        await cat('BRm Old C'),
      ];
      const p = await prod();
      await add(p, { categoryIds: [a] }).expect(201);
      await add(p, { categoryIds: [b] }).expect(201);
      await add(p, { categoryIds: [c] }).expect(201);
      expect(primaryId(await list(p))).toBe(a);
      await bulk({ productIds: [p], categoryIds: [a], mode: 'remove' }).expect(
        200,
      );
      expect(primaryId(await list(p))).toBe(b);
      expect(await detailCategory(p)).toBe(b);
    });

    it('leaves a product that was not in the category alone, and can be repeated', async () => {
      const [a, b] = [await cat('BRm Idem A'), await cat('BRm Idem B')];
      const inA = await prod();
      const inB = await prod();
      await put(inA, { categoryIds: [a] }).expect(200);
      await put(inB, { categoryIds: [b] }).expect(200);
      const first = await bulk({
        productIds: [inA, inB],
        categoryIds: [a],
        mode: 'remove',
      }).expect(200);
      expect(first.body.data).toMatchObject({
        updatedProducts: 1,
        assignmentsRemoved: 1,
      });
      expect(ids(await list(inB))).toEqual([b]);
      const again = await bulk({
        productIds: [inA, inB],
        categoryIds: [a],
        mode: 'remove',
      }).expect(200);
      expect(again.body.data).toMatchObject({
        updatedProducts: 0,
        assignmentsRemoved: 0,
      });
    });

    it('is all or nothing: a product or category that is not in the store rejects the whole request', async () => {
      const [a] = [await cat('BRm Atomic A')];
      const mine = await prod();
      const theirs = await prod({}, bob);
      await put(mine, { categoryIds: [a] }).expect(200);
      const foreignProduct = await bulk({
        productIds: [mine, theirs],
        categoryIds: [a],
        mode: 'remove',
      }).expect(400);
      expect(foreignProduct.body.error.code).toBe('PRODUCT_NOT_FOUND');
      const foreignCategory = await bulk({
        productIds: [mine],
        categoryIds: [a, await cat('BRm Foreign', null, bob)],
        mode: 'remove',
      }).expect(400);
      expect(foreignCategory.body.error.code).toBe('CATEGORY_NOT_FOUND');
      expect(ids(await list(mine))).toEqual([a]);
    });

    it('needs at least one product and one category, and the products permission to write', async () => {
      const a = await cat('BRm Perm A');
      const p = await prod();
      await bulk({ productIds: [p], categoryIds: [], mode: 'remove' }).expect(
        400,
      );
      await bulk({ productIds: [], categoryIds: [a], mode: 'remove' }).expect(
        400,
      );
      await bulk(
        { productIds: [p], categoryIds: [a], mode: 'remove' },
        reader,
      ).expect(403);
    });

    it('leaves the default mode as add', async () => {
      const a = await cat('BRm Default A');
      const p = await prod();
      const res = await bulk({ productIds: [p], categoryIds: [a] }).expect(200);
      expect(res.body.data.mode).toBe('add');
      expect(ids(await list(p))).toEqual([a]);
    });
  });

  describe('excluding a category from the product list', () => {
    const names = async (q: string) =>
      (
        (await alice.get(`/products?${q}`).expect(200)).body.data as {
          name: string;
        }[]
      ).map((p) => p.name);

    it('leaves out the products that are in the category and keeps all the others', async () => {
      const [a, b] = [await cat('Exc A'), await cat('Exc B')];
      await prod({ name: 'Exc In A', categoryId: a });
      const both = await prod({ name: 'Exc In Both' });
      await put(both, { categoryIds: [a, b], primaryCategoryId: b }).expect(
        200,
      );
      await prod({ name: 'Exc In B', categoryId: b });
      await prod({ name: 'Exc In None' });
      expect((await names(`search=Exc&excludeCategory=${a}`)).sort()).toEqual([
        'Exc In B',
        'Exc In None',
      ]);
      expect((await names(`search=Exc&excludeCategory=${b}`)).sort()).toEqual([
        'Exc In A',
        'Exc In None',
      ]);
      // Without it nothing changes.
      expect(await names('search=Exc')).toHaveLength(4);
    });

    it('also leaves out a product whose main category it is, and keeps products that are only in a subcategory', async () => {
      const root = await cat('Exc Root');
      const child = await cat('Exc Child', root);
      await prod({ name: 'Exc Main Root', categoryId: root });
      await prod({ name: 'Exc Only Child', categoryId: child });
      expect(await names(`search=Exc%20Main&excludeCategory=${root}`)).toEqual(
        [],
      );
      expect(await names(`search=Exc%20Only&excludeCategory=${root}`)).toEqual([
        'Exc Only Child',
      ]);
    });

    it('works with the other filters and with paging', async () => {
      const a = await cat('Exc Combo A');
      await prod({ name: 'Exc Combo 1', categoryId: a });
      for (let i = 2; i <= 4; i++)
        await prod({
          name: `Exc Combo ${i}`,
          status: i === 4 ? 'draft' : 'active',
        });
      const page = await alice
        .get(
          `/products?search=Exc%20Combo&excludeCategory=${a}&status=active&limit=1&page=2`,
        )
        .expect(200);
      expect(page.body.meta.total).toBe(2);
      expect(page.body.data).toHaveLength(1);
      const mixed = await alice
        .get(`/products?search=Exc%20Combo&category=${a}&excludeCategory=${a}`)
        .expect(200);
      expect(mixed.body.data).toEqual([]);
    });

    it('rejects an id that is not a category id', async () => {
      await alice.get('/products?excludeCategory=nope').expect(400);
      await alice.get('/products?excludeCategory=').expect(400);
    });

    it("never reveals or excludes anything through another organization's category", async () => {
      const theirs = await cat('Exc Theirs', null, bob);
      await prod({ name: 'Exc Foreign Test' });
      expect(
        await names(`search=Exc%20Foreign&excludeCategory=${theirs}`),
      ).toEqual(['Exc Foreign Test']);
      expect(
        await names(`search=Exc%20Foreign&excludeCategory=${randomUUID()}`),
      ).toEqual(['Exc Foreign Test']);
    });

    it('is open to a read-only member and refused to one without Products access', async () => {
      const a = await cat('Exc Perm A');
      await reader.get(`/products?excludeCategory=${a}`).expect(200);
      await nobody.get(`/products?excludeCategory=${a}`).expect(403);
    });
  });

  describe('permissions and isolation', () => {
    it('lets a read-only member see the categories of a product but not change them', async () => {
      const a = await cat('Perm A');
      const p = await prod({ categoryId: a });
      expect(ids(await list(p, reader))).toEqual([a]);
      await put(p, { categoryIds: [] }, reader).expect(403);
      await add(p, { categoryIds: [a] }, reader).expect(403);
      await remove(p, a, reader).expect(403);
      await bulk({ productIds: [p], categoryIds: [a] }, reader).expect(403);
      expect(ids(await list(p))).toEqual([a]);
    });

    it('refuses a member without Products access', async () => {
      const p = await prod();
      await nobody.get(`/products/${p}/categories`).expect(403);
      await bulk(
        { productIds: [p], categoryIds: [randomUUID()] },
        nobody,
      ).expect(403);
    });

    it('never mixes organizations', async () => {
      const mine = await cat('Mix Mine');
      const theirs = await cat('Mix Theirs', null, bob);
      const myProduct = await prod();
      const theirProduct = await prod({}, bob);
      await put(theirProduct, { categoryIds: [mine] }, bob).expect(400);
      await put(myProduct, { categoryIds: [theirs] }).expect(400);
      await put(theirProduct, { categoryIds: [theirs] }, bob).expect(200);
      await put(theirProduct, { categoryIds: [] }).expect(404);
      await add(theirProduct, { categoryIds: [mine] }).expect(404);
      await remove(theirProduct, theirs).expect(404);
      await bulk({ productIds: [theirProduct], categoryIds: [mine] }).expect(
        400,
      );
      expect(ids(await list(theirProduct, bob))).toEqual([theirs]);
      await bob.delete(`/categories/${theirs}`).expect(409);
    });
  });
});
