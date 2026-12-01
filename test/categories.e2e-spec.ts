import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type Cat = {
  id: string;
  name: string;
  slug: string;
  parentId: string | null;
  parentName: string | null;
  productCount: number;
  childCount: number;
  imagePath: string | null;
  displayOrder: number;
  isActive: boolean;
};

/** Category CRUD: validation, slugs, parents, images, filters, permissions, tenant isolation and safe deletion. */
describe.skipIf(!migrationsAvailable)('categories API (e2e)', () => {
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

  const create = async (body: object, client: Client = alice) =>
    (await client.post('/categories', body).expect(201)).body.data as Cat;

  describe('create and read', () => {
    it('creates a root category with defaults and the new fields', async () => {
      const c = await create({ name: 'Electronics' });
      expect(c).toMatchObject({
        name: 'Electronics',
        slug: 'electronics',
        parentId: null,
        parentName: null,
        productCount: 0,
        childCount: 0,
        imagePath: null,
        displayOrder: 0,
        isActive: true,
      });
    });

    it('creates nested categories (Electronics > Mobiles > Android) and reports child counts', async () => {
      const root = (
        await alice.get('/categories?search=electronics').expect(200)
      ).body.data[0] as Cat;
      const mobiles = await create({ name: 'Mobiles', parentId: root.id });
      const android = await create({ name: 'Android', parentId: mobiles.id });
      expect(android).toMatchObject({
        parentId: mobiles.id,
        parentName: 'Mobiles',
      });
      const rootAfter = (await alice.get(`/categories/${root.id}`).expect(200))
        .body.data as Cat;
      expect(rootAfter.childCount).toBe(1);
      const mobilesAfter = (
        await alice.get(`/categories/${mobiles.id}`).expect(200)
      ).body.data as Cat;
      expect(mobilesAfter.childCount).toBe(1);
    });

    it('stores an explicit slug, order, description and inactive flag', async () => {
      const c = await create({
        name: 'Hidden',
        slug: 'hidden-things',
        displayOrder: 5,
        isActive: false,
        description: 'Not for shoppers',
      });
      expect(c).toMatchObject({
        slug: 'hidden-things',
        displayOrder: 5,
        isActive: false,
        description: 'Not for shoppers',
      });
    });

    it('returns 404 for an unknown id and 400 for a malformed one', async () => {
      const res = await alice.get(`/categories/${randomUUID()}`).expect(404);
      expect(res.body.error.code).toBe('CATEGORY_NOT_FOUND');
      await alice.get('/categories/not-a-uuid').expect(400);
    });
  });

  describe('slugs', () => {
    it('numbers an automatic slug that is taken (android, android-2, android-3)', async () => {
      const a = await create({ name: 'Wearables' });
      const b = await create({ name: 'Wearables' });
      const c = await create({ name: 'Wearables' });
      expect([a.slug, b.slug, c.slug]).toEqual([
        'wearables',
        'wearables-2',
        'wearables-3',
      ]);
    });

    it('gives concurrent requests with the same name different slugs', async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          alice.post('/categories', { name: 'Parallel' }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
      const slugs = results.map((r) => (r.body.data as Cat).slug);
      expect(new Set(slugs).size).toBe(5);
      expect(slugs).toContain('parallel');
    });

    it('refuses an explicit duplicate slug with 409, also on update', async () => {
      await create({ name: 'First', slug: 'taken-slug' });
      const dup = await alice
        .post('/categories', { name: 'Second', slug: 'taken-slug' })
        .expect(409);
      expect(dup.body.error).toMatchObject({
        code: 'CATEGORY_SLUG_TAKEN',
        details: { slug: 'This slug is already in use.' },
      });
      const other = await create({ name: 'Third' });
      await alice
        .patch(`/categories/${other.id}`, { slug: 'taken-slug' })
        .expect(409);
    });

    it('allows the same slug in another organization', async () => {
      await create({ name: 'Shared', slug: 'shared-slug' });
      const b = await create({ name: 'Shared', slug: 'shared-slug' }, bob);
      expect(b.slug).toBe('shared-slug');
    });
  });

  describe('validation', () => {
    const bad = async (body: object, field?: string) => {
      const res = await alice.post('/categories', body).expect(400);
      if (field)
        expect(JSON.stringify(res.body.error.details)).toContain(field);
    };

    it('rejects an empty or too long name', async () => {
      await bad({ name: '   ' });
      await bad({ name: 'x'.repeat(81) });
      await bad({});
    });

    it('rejects a malformed slug', async () => {
      await bad({ name: 'Ok', slug: 'Not Valid' });
      await bad({ name: 'Ok', slug: 'a' });
      await bad({ name: 'Ok', slug: 'double--hyphen' });
    });

    it('rejects a bad display order, flag, description, parent id and unknown fields', async () => {
      await bad({ name: 'Ok', displayOrder: -1 }, 'isplay');
      await bad({ name: 'Ok', displayOrder: 1.5 });
      await bad({ name: 'Ok', displayOrder: 100001 });
      await bad({ name: 'Ok', isActive: 'yes' });
      await bad({ name: 'Ok', description: 'x'.repeat(1001) });
      await bad({ name: 'Ok', parentId: 'nope' });
      await bad({ name: 'Ok', tenantId: w.tenantB });
    });

    it('rejects a parent that does not exist and a parent of another organization', async () => {
      const missing = await alice
        .post('/categories', { name: 'Orphan', parentId: randomUUID() })
        .expect(400);
      expect(missing.body.error.code).toBe('PARENT_NOT_FOUND');
      const foreign = await create({ name: 'Bobs Parent' }, bob);
      const res = await alice
        .post('/categories', { name: 'Cross', parentId: foreign.id })
        .expect(400);
      expect(res.body.error.code).toBe('PARENT_NOT_FOUND');
    });

    it('rejects a client id that is its own parent', async () => {
      const id = randomUUID();
      const res = await alice
        .post('/categories', { id, name: 'Self', parentId: id })
        .expect(400);
      expect(res.body.error.code).toBe('CATEGORY_CYCLE');
    });

    it('rejects an id that is already used (409)', async () => {
      const c = await create({ name: 'Has Id' });
      const res = await alice
        .post('/categories', { id: c.id, name: 'Same Id' })
        .expect(409);
      expect(res.body.error.code).toBe('ID_TAKEN');
    });
  });

  describe('update and move', () => {
    it('changes only the fields that are sent', async () => {
      const c = await create({
        name: 'Patch Me',
        description: 'before',
        displayOrder: 3,
      });
      const res = (
        await alice
          .patch(`/categories/${c.id}`, { name: 'Patched', isActive: false })
          .expect(200)
      ).body.data as Cat & { description: string };
      expect(res).toMatchObject({
        name: 'Patched',
        slug: c.slug,
        description: 'before',
        displayOrder: 3,
        isActive: false,
      });
    });

    it('moves a category under another one and back to the top level, keeping its children', async () => {
      const a = await create({ name: 'Move A' });
      const b = await create({ name: 'Move B' });
      const child = await create({ name: 'Move Child', parentId: a.id });
      await alice.patch(`/categories/${a.id}`, { parentId: b.id }).expect(200);
      const kept = (await alice.get(`/categories/${child.id}`).expect(200)).body
        .data as Cat;
      expect(kept.parentId).toBe(a.id);
      const moved = (
        await alice.patch(`/categories/${a.id}`, { parentId: null }).expect(200)
      ).body.data as Cat;
      expect(moved.parentId).toBeNull();
    });

    it('refuses to move a category under itself or under one of its descendants', async () => {
      const a = await create({ name: 'Loop A' });
      const b = await create({ name: 'Loop B', parentId: a.id });
      const c = await create({ name: 'Loop C', parentId: b.id });
      for (const parentId of [a.id, c.id]) {
        const res = await alice
          .patch(`/categories/${a.id}`, { parentId })
          .expect(400);
        expect(res.body.error.code).toBe('CATEGORY_CYCLE');
      }
      const unchanged = (await alice.get(`/categories/${a.id}`).expect(200))
        .body.data as Cat;
      expect(unchanged.parentId).toBeNull();
    });

    it('returns 404 for a category that does not exist or belongs to another organization', async () => {
      const mine = await create({ name: 'Only Mine' });
      await bob.patch(`/categories/${mine.id}`, { name: 'Stolen' }).expect(404);
      await alice
        .patch(`/categories/${randomUUID()}`, { name: 'Ghost' })
        .expect(404);
    });

    it('ignores a null display order or flag instead of failing', async () => {
      const c = await create({ name: 'Nulls', displayOrder: 4 });
      const res = (
        await alice
          .patch(`/categories/${c.id}`, { displayOrder: null, isActive: null })
          .expect(200)
      ).body.data as Cat;
      expect(res).toMatchObject({ displayOrder: 4, isActive: true });
    });
  });

  describe('images', () => {
    const imagePath = (tenant: string, id: string) =>
      `${tenant}/categories/${id}/${randomUUID()}.png`;

    it('stores a verified image, replaces it and deletes the old file, clears it and deletes the file', async () => {
      const id = randomUUID();
      const first = imagePath(w.tenantA, id);
      const second = imagePath(w.tenantA, id);
      t.storage.upload(first);
      t.storage.upload(second);
      const created = await create({ id, name: 'Pictured', imagePath: first });
      expect(created.imagePath).toBe(first);

      const replaced = (
        await alice
          .patch(`/categories/${id}`, { imagePath: second })
          .expect(200)
      ).body.data as Cat;
      expect(replaced.imagePath).toBe(second);
      expect(t.storage.removed).toContain(first);

      const cleared = (
        await alice.patch(`/categories/${id}`, { imagePath: null }).expect(200)
      ).body.data as Cat;
      expect(cleared.imagePath).toBeNull();
      expect(t.storage.removed).toContain(second);
    });

    it('deletes the image file when the category is deleted', async () => {
      const id = randomUUID();
      const path = imagePath(w.tenantA, id);
      t.storage.upload(path);
      await create({ id, name: 'Short Lived', imagePath: path });
      await alice.delete(`/categories/${id}`).expect(200);
      expect(t.storage.removed).toContain(path);
    });

    it('rejects an image that was never uploaded, one in another folder, and one of another organization', async () => {
      const id = randomUUID();
      await alice
        .post('/categories', {
          id,
          name: 'No File',
          imagePath: imagePath(w.tenantA, id),
        })
        .expect(400);
      const elsewhere = imagePath(w.tenantA, randomUUID());
      t.storage.upload(elsewhere);
      await alice
        .post('/categories', { id, name: 'Wrong Folder', imagePath: elsewhere })
        .expect(400);
      const foreign = imagePath(w.tenantB, id);
      t.storage.upload(foreign);
      await alice
        .post('/categories', { id, name: 'Foreign', imagePath: foreign })
        .expect(400);
      await alice.get(`/categories/${id}`).expect(404);
    });

    it('issues upload links in the category folder of the caller organization only', async () => {
      const id = randomUUID();
      const res = await alice
        .post('/uploads/signed-urls', {
          scope: 'category',
          ownerId: id,
          files: [{ type: 'image/png', size: 1000 }],
        })
        .expect(201);
      expect(res.body.data[0].path).toBe(`${w.tenantA}/categories/${id}/0.png`);
      const theirs = await bob
        .post('/uploads/signed-urls', {
          scope: 'category',
          ownerId: id,
          files: [{ type: 'image/png', size: 1000 }],
        })
        .expect(201);
      expect(
        theirs.body.data[0].path.startsWith(`${w.tenantB}/categories/`),
      ).toBe(true);
      await alice
        .post('/uploads/signed-urls', {
          scope: 'category',
          files: [{ type: 'image/png', size: 1000 }],
        })
        .expect(400);
      await reader
        .post('/uploads/signed-urls', {
          scope: 'category',
          ownerId: id,
          files: [{ type: 'image/png', size: 1000 }],
        })
        .expect(403);
    });
  });

  describe('list filters and order', () => {
    let rootId: string;
    beforeAll(async () => {
      rootId = (await create({ name: 'Zeta Root', displayOrder: 1 })).id;
      await create({ name: 'Alpha Root', displayOrder: 2 });
      await create({ name: 'Zeta Child', parentId: rootId, isActive: false });
    });

    it('sorts by display order, then name', async () => {
      const list = (await alice.get('/categories?search=root').expect(200)).body
        .data as Cat[];
      expect(list.map((c) => c.name)).toEqual(['Zeta Root', 'Alpha Root']);
    });

    it('searches name and slug without treating % or _ as wildcards', async () => {
      const byName = (await alice.get('/categories?search=zeta').expect(200))
        .body.data as Cat[];
      expect(byName.map((c) => c.name).sort()).toEqual([
        'Zeta Child',
        'Zeta Root',
      ]);
      const bySlug = (
        await alice.get('/categories?search=alpha-root').expect(200)
      ).body.data as Cat[];
      expect(bySlug).toHaveLength(1);
      expect(
        (await alice.get('/categories?search=%25').expect(200)).body.data,
      ).toEqual([]);
    });

    it('filters by active state and by parent', async () => {
      const inactive = (
        await alice.get('/categories?isActive=false&search=zeta').expect(200)
      ).body.data as Cat[];
      expect(inactive.map((c) => c.name)).toEqual(['Zeta Child']);
      const children = (
        await alice.get(`/categories?parentId=${rootId}`).expect(200)
      ).body.data as Cat[];
      expect(children.map((c) => c.name)).toEqual(['Zeta Child']);
      const roots = (
        await alice.get('/categories?parentId=root&search=zeta').expect(200)
      ).body.data as Cat[];
      expect(roots.map((c) => c.name)).toEqual(['Zeta Root']);
    });

    it('rejects a bad filter and never lists another organization', async () => {
      await alice.get('/categories?isActive=maybe').expect(400);
      await alice.get('/categories?parentId=nope').expect(400);
      const theirs = (await bob.get('/categories?search=zeta').expect(200)).body
        .data as Cat[];
      expect(theirs).toEqual([]);
    });

    it('without any filter still returns every category with the original fields', async () => {
      const list = (await alice.get('/categories').expect(200)).body
        .data as Cat[];
      expect(list.length).toBeGreaterThan(5);
      expect(list[0]).toHaveProperty('parentName');
      expect(list[0]).toHaveProperty('productCount');
      expect(list[0]).toHaveProperty('createdAt');
    });
  });

  describe('permissions', () => {
    it('lets a read-only member view but not change categories', async () => {
      const c = await create({ name: 'Read Only Target' });
      await reader.get(`/categories/${c.id}`).expect(200);
      await reader.get('/categories').expect(200);
      await reader.post('/categories', { name: 'Nope' }).expect(403);
      await reader.patch(`/categories/${c.id}`, { name: 'Nope' }).expect(403);
      await reader.delete(`/categories/${c.id}`).expect(403);
    });

    it('hides categories from a member without Products access', async () => {
      await nobody.get('/categories').expect(403);
    });
  });

  describe('deleting', () => {
    it('deletes an empty category', async () => {
      const c = await create({ name: 'Empty' });
      await alice.delete(`/categories/${c.id}`).expect(200);
      await alice.get(`/categories/${c.id}`).expect(404);
    });

    it('refuses a category with children (409) and deletes nothing', async () => {
      const parent = await create({ name: 'Has Kids' });
      const child = await create({ name: 'Kid', parentId: parent.id });
      const res = await alice.delete(`/categories/${parent.id}`).expect(409);
      expect(res.body.error).toMatchObject({
        code: 'CATEGORY_HAS_DEPENDENCIES',
        details: { children: 1, products: 0 },
      });
      expect(res.body.message).toMatch(/1 subcategory/);
      const kid = (await alice.get(`/categories/${child.id}`).expect(200)).body
        .data as Cat;
      expect(kid.parentId).toBe(parent.id);
    });

    it('refuses a category that is the primary category of a product', async () => {
      const c = await create({ name: 'Primary Of' });
      const product = (
        await alice
          .post('/products', { name: 'Tagged', price: '10', categoryId: c.id })
          .expect(201)
      ).body.data as { id: string };
      const res = await alice.delete(`/categories/${c.id}`).expect(409);
      expect(res.body.error.details).toEqual({ children: 0, products: 1 });
      expect(res.body.message).toMatch(/1 product\b/);
      const after = (await alice.get(`/products/${product.id}`).expect(200))
        .body.data as { categoryId: string };
      expect(after.categoryId).toBe(c.id);
    });

    it('refuses a category that only has an assignment row, and reports both counts', async () => {
      const c = await create({ name: 'Assigned To' });
      const child = await create({ name: 'Assigned Child', parentId: c.id });
      const p = (
        await alice
          .post('/products', { name: 'Linked', price: '10' })
          .expect(201)
      ).body.data as { id: string };
      await t.db.asOwner((pg) =>
        pg.query(
          'insert into product_categories (tenant_id, product_id, category_id) values ($1,$2,$3)',
          [w.tenantA, p.id, c.id],
        ),
      );
      const res = await alice.delete(`/categories/${c.id}`).expect(409);
      expect(res.body.error.details).toEqual({ children: 1, products: 1 });
      expect(res.body.message).toBe(
        'This category still has 1 subcategory and 1 product. Move or remove them first, then delete it.',
      );
      // Once the dependencies are gone the delete works.
      await t.db.asOwner((pg) =>
        pg.query('delete from product_categories where category_id = $1', [
          c.id,
        ]),
      );
      await alice.delete(`/categories/${child.id}`).expect(200);
      await alice.delete(`/categories/${c.id}`).expect(200);
    });

    it('returns 404 for another organization and for an unknown id', async () => {
      const c = await create({ name: 'Not Yours' });
      await bob.delete(`/categories/${c.id}`).expect(404);
      await alice.delete(`/categories/${randomUUID()}`).expect(404);
      await alice.get(`/categories/${c.id}`).expect(200);
    });
  });
});
