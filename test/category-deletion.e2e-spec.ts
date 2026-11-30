import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type Cat = {
  id: string;
  name: string;
  parentId: string | null;
  displayOrder: number;
  productCount: number;
  childCount: number;
};
type Assigned = { id: string; isPrimary: boolean };

/**
 * Deleting a category: what depends on it, the explicit choices, where things go, and that it is all one step.
 *
 *   Electronics
 *   ├─ Mobiles
 *   │   └─ Android
 *   └─ Laptops
 */
describe.skipIf(!migrationsAvailable)('category deletion (e2e)', () => {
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

  let seq = 0;
  const cat = async (
    name: string,
    parentId: string | null = null,
    extra: object = {},
    client: Client = alice,
  ) =>
    (
      await client
        .post('/categories', { name: `${name} ${++seq}`, parentId, ...extra })
        .expect(201)
    ).body.data as Cat;
  const prod = async (extra: object = {}, client: Client = alice) =>
    (
      await client
        .post('/products', { name: `Item ${++seq}`, price: '10', ...extra })
        .expect(201)
    ).body.data.id as string;
  const assigned = async (productId: string) =>
    (await alice.get(`/products/${productId}/categories`).expect(200)).body
      .data as Assigned[];
  const ids = (a: Assigned[]) => a.map((c) => c.id).sort();
  const mainOf = async (productId: string) =>
    (await alice.get(`/products/${productId}`).expect(200)).body.data
      .categoryId as string | null;
  const get = async (id: string, client: Client = alice) =>
    (await client.get(`/categories/${id}`).expect(200)).body.data as Cat;
  const kids = async (parentId: string | null) =>
    (
      (
        await alice
          .get(`/categories?parentId=${parentId ?? 'root'}`)
          .expect(200)
      ).body.data as Cat[]
    ).map((c) => c.id);
  const del = (id: string, query = '', client: Client = alice) =>
    client.delete(`/categories/${id}${query ? `?${query}` : ''}`);
  const put = (p: string, body: object) =>
    alice.put(`/products/${p}/categories`, body);

  describe('what depends on a category', () => {
    it('counts subcategories, products, and the products that would be left without a category', async () => {
      const x = await cat('Dep X');
      await cat('Dep Child', x.id);
      await cat('Dep Child B', x.id);
      const other = await cat('Dep Other');
      const only = await prod({ categoryId: x.id });
      const shared = await prod();
      await put(shared, {
        categoryIds: [x.id, other.id],
        primaryCategoryId: x.id,
      }).expect(200);
      const res = await alice
        .get(`/categories/${x.id}/dependencies`)
        .expect(200);
      expect(res.body.data).toEqual({
        childCount: 2,
        productCount: 2,
        uncategorisedIfRemoved: 1,
      });
      expect(only).toBeTruthy();
    });

    it('is all zeros for an empty category, and read-only', async () => {
      const empty = await cat('Dep Empty');
      expect(
        (await alice.get(`/categories/${empty.id}/dependencies`).expect(200))
          .body.data,
      ).toEqual({
        childCount: 0,
        productCount: 0,
        uncategorisedIfRemoved: 0,
      });
      await alice.get(`/categories/${empty.id}/dependencies`).expect(200);
      expect((await get(empty.id)).childCount).toBe(0);
    });

    it('answers 404 for another organization, 400 for a bad id, and is open to read-only members', async () => {
      const mine = await cat('Dep Iso');
      await bob.get(`/categories/${mine.id}/dependencies`).expect(404);
      await alice.get(`/categories/${randomUUID()}/dependencies`).expect(404);
      await alice.get('/categories/nope/dependencies').expect(400);
      await reader.get(`/categories/${mine.id}/dependencies`).expect(200);
      await nobody.get(`/categories/${mine.id}/dependencies`).expect(403);
    });
  });

  describe('a category with nothing depending on it', () => {
    it('is deleted, and the answer says nothing was moved', async () => {
      const empty = await cat('Del Empty');
      const res = await del(empty.id).expect(200);
      expect(res.body.data).toEqual({
        movedChildren: 0,
        movedProducts: 0,
        detachedProducts: 0,
        uncategorisedProducts: 0,
      });
      await alice.get(`/categories/${empty.id}`).expect(404);
    });

    it('ignores choices that have nothing to apply to, even ones for a category that does not exist', async () => {
      const empty = await cat('Del Ignore');
      await del(
        empty.id,
        `childrenTo=${randomUUID()}&productsTo=${randomUUID()}`,
      ).expect(200);
    });
  });

  describe('it never decides for the caller', () => {
    it('refuses when a needed choice is missing, says what is unresolved, and changes nothing', async () => {
      const x = await cat('Need X');
      const child = await cat('Need Child', x.id);
      const p = await prod({ categoryId: x.id });

      const both = await del(x.id).expect(409);
      expect(both.body.error).toMatchObject({
        code: 'CATEGORY_HAS_DEPENDENCIES',
        details: { children: 1, products: 1 },
      });
      const onlyProducts = await del(x.id, 'childrenTo=root').expect(409);
      expect(onlyProducts.body.error.details).toEqual({
        children: 0,
        products: 1,
      });
      expect(onlyProducts.body.message).toBe(
        'This category still has 1 product. Move or remove them first, then delete it.',
      );
      const onlyChildren = await del(x.id, 'productsTo=none').expect(409);
      expect(onlyChildren.body.error.details).toEqual({
        children: 1,
        products: 0,
      });

      // Nothing moved, nothing deleted.
      expect((await get(child.id)).parentId).toBe(x.id);
      expect(await mainOf(p)).toBe(x.id);
      await alice.get(`/categories/${x.id}`).expect(200);
    });

    it('rejects malformed choices', async () => {
      const x = await cat('Bad Choice');
      await del(x.id, 'childrenTo=nope').expect(400);
      await del(x.id, 'productsTo=nope').expect(400);
      await del(x.id, 'childrenTo=').expect(400);
      await del(x.id, 'productsTo=ROOT').expect(400);
      await del(x.id, 'unknown=1').expect(400);
      await alice.get(`/categories/${x.id}`).expect(200);
    });
  });

  describe('moving subcategories', () => {
    it('moves them to the top level, after the existing top-level categories, in their current order, with their own branches', async () => {
      const x = await cat('Kid Root X');
      const a = await cat('Kid A', x.id, { displayOrder: 5 });
      const b = await cat('Kid B', x.id, { displayOrder: 1 });
      const deep = await cat('Kid Deep', a.id);
      const rootsBefore = await kids(null);
      const res = await del(x.id, 'childrenTo=root').expect(200);
      expect(res.body.data).toMatchObject({ movedChildren: 2 });
      const bAfter = await get(b.id);
      const aAfter = await get(a.id);
      expect(bAfter.parentId).toBeNull();
      expect(aAfter.parentId).toBeNull();
      // b was before a, and both come after every top-level category that was already there.
      expect(bAfter.displayOrder).toBeLessThan(aAfter.displayOrder);
      for (const id of rootsBefore.filter((r) => r !== x.id))
        expect((await get(id)).displayOrder).toBeLessThan(bAfter.displayOrder);
      expect((await get(deep.id)).parentId).toBe(a.id);
      await alice.get(`/categories/${x.id}`).expect(404);
    });

    it('moves them into another category, after its own children', async () => {
      const target = await cat('Kid Target');
      const existing = await cat('Kid Existing', target.id, {
        displayOrder: 3,
      });
      const x = await cat('Kid Move X');
      const a = await cat('Kid Move A', x.id);
      const b = await cat('Kid Move B', x.id);
      await del(x.id, `childrenTo=${target.id}`).expect(200);
      const after = (
        await alice.get(`/categories?parentId=${target.id}`).expect(200)
      ).body.data as Cat[];
      expect(after.map((c) => c.id)).toEqual([existing.id, a.id, b.id]);
      const orders = after.map((c) => c.displayOrder);
      expect(new Set(orders).size).toBe(3);
      expect(orders[0]).toBeLessThan(orders[1]);
    });

    it('refuses a target that is the category itself or inside it, or does not exist, and changes nothing', async () => {
      const x = await cat('Cyc X');
      const child = await cat('Cyc Child', x.id);
      const grand = await cat('Cyc Grand', child.id);
      for (const target of [x.id, child.id, grand.id]) {
        const res = await del(x.id, `childrenTo=${target}`).expect(400);
        expect(res.body.error.code).toBe('CATEGORY_CYCLE');
      }
      const missing = await del(x.id, `childrenTo=${randomUUID()}`).expect(400);
      expect(missing.body.error.code).toBe('PARENT_NOT_FOUND');
      const foreign = await cat('Cyc Foreign', null, {}, bob);
      expect(
        (await del(x.id, `childrenTo=${foreign.id}`).expect(400)).body.error
          .code,
      ).toBe('PARENT_NOT_FOUND');
      expect((await get(child.id)).parentId).toBe(x.id);
      expect((await get(grand.id)).parentId).toBe(child.id);
      await alice.get(`/categories/${x.id}`).expect(200);
    });
  });

  describe('moving or detaching products', () => {
    it('only takes them out of the category: they keep their others, the oldest remaining becomes the main one, and the rest are uncategorised', async () => {
      const x = await cat('Det X');
      const a = await cat('Det A');
      const b = await cat('Det B');
      const onlyHere = await prod({ categoryId: x.id });
      const withOthers = await prod();
      await alice
        .post(`/products/${withOthers}/categories`, { categoryIds: [x.id] })
        .expect(201);
      await alice
        .post(`/products/${withOthers}/categories`, { categoryIds: [a.id] })
        .expect(201);
      await alice
        .post(`/products/${withOthers}/categories`, { categoryIds: [b.id] })
        .expect(201);
      expect(await mainOf(withOthers)).toBe(x.id);
      const notMain = await prod();
      await put(notMain, {
        categoryIds: [a.id, x.id],
        primaryCategoryId: a.id,
      }).expect(200);

      const res = await del(x.id, 'productsTo=none').expect(200);
      expect(res.body.data).toEqual({
        movedChildren: 0,
        movedProducts: 0,
        detachedProducts: 3,
        uncategorisedProducts: 1,
      });
      expect(await assigned(onlyHere)).toEqual([]);
      expect(await mainOf(onlyHere)).toBeNull();
      expect(ids(await assigned(withOthers))).toEqual([a.id, b.id].sort());
      expect(await mainOf(withOthers)).toBe(a.id); // oldest remaining
      expect(await mainOf(notMain)).toBe(a.id); // its main category was never this one
      // The products themselves are untouched.
      await alice.get(`/products/${onlyHere}`).expect(200);
    });

    it('moves them to another category: added there once, main category follows, assignments to the deleted one are gone', async () => {
      const x = await cat('Mv X');
      const target = await cat('Mv Target');
      const third = await cat('Mv Third');
      const p1 = await prod({ categoryId: x.id });
      const p2 = await prod();
      await put(p2, {
        categoryIds: [x.id, third.id, target.id],
        primaryCategoryId: third.id,
      }).expect(200);
      const res = await del(x.id, `productsTo=${target.id}`).expect(200);
      expect(res.body.data).toMatchObject({
        movedProducts: 2,
        detachedProducts: 0,
        uncategorisedProducts: 0,
      });
      expect(ids(await assigned(p1))).toEqual([target.id]);
      expect(await mainOf(p1)).toBe(target.id);
      // p2 was already in the target: no duplicate, and its own main category is kept.
      expect(ids(await assigned(p2))).toEqual([third.id, target.id].sort());
      expect(await mainOf(p2)).toBe(third.id);
      expect((await get(target.id)).productCount).toBe(2);
      const rows = await t.db.asOwner((pg) =>
        pg.query('select 1 from product_categories where category_id = $1', [
          x.id,
        ]),
      );
      expect(rows.rows).toHaveLength(0);
    });

    it('may move them into a category inside the one being deleted, once its subcategories are moved out', async () => {
      const x = await cat('Desc X');
      const d = await cat('Desc D', x.id);
      const p = await prod({ categoryId: x.id });
      await del(x.id, `childrenTo=root&productsTo=${d.id}`).expect(200);
      expect((await get(d.id)).parentId).toBeNull();
      expect(ids(await assigned(p))).toEqual([d.id]);
      expect(await mainOf(p)).toBe(d.id);
    });

    it("refuses the category itself, an unknown category and another organization's, and changes nothing", async () => {
      const x = await cat('Bad Prod X');
      const p = await prod({ categoryId: x.id });
      const own = await del(x.id, `productsTo=${x.id}`).expect(400);
      expect(own.body.error.code).toBe('CATEGORY_TARGET_INVALID');
      const missing = await del(x.id, `productsTo=${randomUUID()}`).expect(400);
      expect(missing.body.error.code).toBe('CATEGORY_NOT_FOUND');
      const foreign = await cat('Bad Prod Foreign', null, {}, bob);
      expect(
        (await del(x.id, `productsTo=${foreign.id}`).expect(400)).body.error
          .code,
      ).toBe('CATEGORY_NOT_FOUND');
      expect(await mainOf(p)).toBe(x.id);
      await alice.get(`/categories/${x.id}`).expect(200);
    });

    it('handles many products at once', async () => {
      const x = await cat('Bulk X');
      const target = await cat('Bulk Target');
      const many = await Promise.all(
        Array.from({ length: 25 }, () => prod({ categoryId: x.id })),
      );
      const res = await del(x.id, `productsTo=${target.id}`).expect(200);
      expect(res.body.data.movedProducts).toBe(25);
      expect((await get(target.id)).productCount).toBe(25);
      expect(await mainOf(many[0])).toBe(target.id);
    });
  });

  describe('one step, all or nothing', () => {
    it('rolls everything back when the final delete fails, after the subcategories and products were already moved', async () => {
      const x = await cat('Roll X');
      const child = await cat('Roll Child', x.id);
      const target = await cat('Roll Target');
      const p = await prod({ categoryId: x.id });
      // A trigger that makes the delete of this one category fail, as the very last step of the request.
      await t.db.asOwner((pg) =>
        pg.exec(`
          create or replace function public.test_refuse_delete() returns trigger language plpgsql as $$
          begin raise exception 'delete refused for the test'; end $$;
          drop trigger if exists test_refuse_delete on public.categories;
          create trigger test_refuse_delete before delete on public.categories
            for each row when (old.id = '${x.id}') execute function public.test_refuse_delete();
        `),
      );
      try {
        const res = await del(
          x.id,
          `childrenTo=${target.id}&productsTo=${target.id}`,
        );
        expect(res.status).toBeGreaterThanOrEqual(400);
        // Neither the move of the subcategory nor the move of the product happened.
        expect((await get(child.id)).parentId).toBe(x.id);
        expect(ids(await assigned(p))).toEqual([x.id]);
        expect(await mainOf(p)).toBe(x.id);
        expect((await get(target.id)).childCount).toBe(0);
        expect((await get(target.id)).productCount).toBe(0);
      } finally {
        await t.db.asOwner((pg) =>
          pg.exec(`
            drop trigger if exists test_refuse_delete on public.categories;
            drop function if exists public.test_refuse_delete();
          `),
        );
      }
      // Without the trigger the same request works.
      await del(x.id, `childrenTo=${target.id}&productsTo=${target.id}`).expect(
        200,
      );
      expect((await get(child.id)).parentId).toBe(target.id);
    });

    it('lets only one of two deletes of the same category succeed', async () => {
      const x = await cat('Race X');
      const [r1, r2] = await Promise.all([del(x.id), del(x.id)]);
      expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 404]);
    });
  });

  describe('permissions and isolation', () => {
    it('refuses members who cannot delete catalog items, and other organizations', async () => {
      const x = await cat('Perm X');
      await del(x.id, '', reader).expect(403);
      await del(x.id, '', nobody).expect(403);
      await del(x.id, '', bob).expect(404);
      await alice.get(`/categories/${x.id}`).expect(200);
    });
  });

  describe('the database protects what the API protects (migration 0077)', () => {
    const failure = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        return '';
      } catch (e) {
        const err = e as { code?: string; cause?: { code?: string } };
        return err.code ?? err.cause?.code ?? 'unknown';
      }
    };
    const rawDelete = (id: string) =>
      t.db.asOwner((pg) =>
        pg.query('delete from categories where id = $1', [id]),
      );

    it('refuses a raw delete of a category that has subcategories, or products, and leaves them as they were', async () => {
      const x = await cat('Raw X');
      const child = await cat('Raw Child', x.id);
      expect(await failure(() => rawDelete(x.id))).toBe('23503');
      expect((await get(child.id)).parentId).toBe(x.id);

      const y = await cat('Raw Y');
      const p = await prod({ categoryId: y.id });
      expect(await failure(() => rawDelete(y.id))).toBe('23503');
      expect(await mainOf(p)).toBe(y.id);
    });

    it('refuses a parent in another organization (23503) and still allows a top-level category', async () => {
      const mine = await cat('Raw Mine');
      const foreign = await cat('Raw Foreign', null, {}, bob);
      expect(
        await failure(() =>
          t.db.asOwner((pg) =>
            pg.query('update categories set parent_id = $2 where id = $1', [
              mine.id,
              foreign.id,
            ]),
          ),
        ),
      ).toBe('23503');
      expect(
        await failure(() =>
          t.db.asOwner((pg) =>
            pg.query('update categories set parent_id = null where id = $1', [
              mine.id,
            ]),
          ),
        ),
      ).toBe('');
    });
  });
});
