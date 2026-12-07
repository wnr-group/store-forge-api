import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncThemeCatalogue } from '../src/modules/themes/catalogue/sync.js';
import { anonymous, as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type Cat = {
  id: string;
  name: string;
  parentId: string | null;
  displayOrder: number;
  isActive: boolean;
  productCount: number;
  childCount: number;
};
type Node = Cat & { depth: number; children: Node[] };
type Item = { id: string; name: string; isDirect: boolean };

/**
 * Category management, start to finish, through the real HTTP API: one store grows a catalogue, products are put in several
 * categories, listed with filters, categories are moved, a category is deleted with its contents moved, and the shopper-facing
 * data and the existing product features keep working. Each step builds on the one before.
 */
describe.skipIf(!migrationsAvailable)('category management, end to end', () => {
  let t: TestApp;
  let w: World;
  let alice: Client;
  let bob: Client;
  let reader: Client;
  let nobody: Client;

  // the catalogue built in the first steps
  let electronics: Cat;
  let mobiles: Cat;
  let laptops: Cat;
  const chain: Cat[] = []; // Android > Samsung > Galaxy > Ultra > Pro (five levels under Mobiles)
  const prod: Record<string, string> = {};

  beforeAll(async () => {
    const db = await createTestDb();
    w = await seedWorld(db);
    await db.asOwner((pg) => syncThemeCatalogue(drizzle(pg) as never));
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

  const mk = async (
    name: string,
    parentId: string | null = null,
    extra: object = {},
    client: Client = alice,
  ) =>
    (await client.post('/categories', { name, parentId, ...extra }).expect(201))
      .body.data as Cat;
  const mkProduct = async (
    name: string,
    body: object = {},
    client: Client = alice,
  ) => {
    const created = (
      await client
        .post('/products', { name, price: '100', ...body })
        .expect(201)
    ).body.data as { id: string };
    prod[name] = created.id;
    return created.id;
  };
  const tree = async (query = '', client: Client = alice) =>
    (await client.get(`/categories/tree${query}`).expect(200)).body
      .data as Node[];
  const names = (nodes: Node[]): string =>
    nodes
      .map((n) =>
        n.children.length ? `${n.name}(${names(n.children)})` : n.name,
      )
      .join(',');
  const listing = async (id: string, query = '') =>
    (
      await alice
        .get(`/categories/${id}/products${query ? `?${query}` : ''}`)
        .expect(200)
    ).body as {
      data: Item[];
      meta: { total: number; directCount: number; totalCount: number };
    };
  const cats = async (productId: string) =>
    (
      (await alice.get(`/products/${productId}/categories`).expect(200)).body
        .data as {
        id: string;
        isPrimary: boolean;
      }[]
    ).map((c) => c.id);
  const detail = async (productId: string) =>
    (await alice.get(`/products/${productId}`).expect(200)).body.data as {
      categoryId: string | null;
      slug: string;
    };

  describe('1. building the catalogue', () => {
    it('creates root, one-level, five-level and several children, and shows them as one tree', async () => {
      electronics = await mk('Electronics', null, { displayOrder: 0 });
      mobiles = await mk('Mobiles', electronics.id, { displayOrder: 0 });
      laptops = await mk('Laptops', electronics.id, { displayOrder: 1 });
      let parent = mobiles.id;
      for (const name of ['Android', 'Samsung', 'Galaxy', 'Ultra', 'Pro']) {
        const c = await mk(name, parent);
        chain.push(c);
        parent = c.id;
      }
      expect(names(await tree())).toBe(
        'Electronics(Mobiles(Android(Samsung(Galaxy(Ultra(Pro))))),Laptops)',
      );
      const deepest = (
        await alice
          .get(`/categories/${chain[4].id}/ancestors?includeSelf=true`)
          .expect(200)
      ).body.data as {
        name: string;
      }[];
      expect(deepest.map((c) => c.name)).toEqual(
        [
          'Electronics',
          'Mobiles',
          'Android',
          'Samsung',
          'Galaxy',
          'Ultra',
          'Pro',
        ].slice(0, deepest.length),
      );
      expect(deepest).toHaveLength(7);
    });

    it('keeps another organization out of it', async () => {
      expect(await tree('', bob)).toEqual([]);
      await bob.get(`/categories/${electronics.id}`).expect(404);
      await bob
        .patch(`/categories/${electronics.id}`, { name: 'Hacked' })
        .expect(404);
      await bob.get(`/categories/${electronics.id}/products`).expect(404);
    });

    it('edits a category: name, order, active flag', async () => {
      const res = await alice
        .patch(`/categories/${laptops.id}`, {
          name: 'Notebooks',
          displayOrder: 2,
          isActive: false,
        })
        .expect(200);
      expect(res.body.data).toMatchObject({
        name: 'Notebooks',
        displayOrder: 2,
        isActive: false,
      });
      await alice
        .patch(`/categories/${laptops.id}`, { name: 'Laptops', isActive: true })
        .expect(200);
    });
  });

  describe('2. moving categories', () => {
    it('moves a branch to another parent, keeping everything below it', async () => {
      const side = await mk('Accessories', electronics.id);
      await alice
        .patch(`/categories/${chain[1].id}/move`, { parentId: side.id })
        .expect(200); // Samsung and below
      expect(names(await tree(`?rootId=${side.id}`))).toBe(
        'Accessories(Samsung(Galaxy(Ultra(Pro))))',
      );
      // and back
      await alice
        .patch(`/categories/${chain[1].id}/move`, { parentId: chain[0].id })
        .expect(200);
      expect(names(await tree(`?rootId=${chain[0].id}`))).toBe(
        'Android(Samsung(Galaxy(Ultra(Pro))))',
      );
      await alice.delete(`/categories/${side.id}`).expect(200);
    });

    it('moves a category to the top level and refuses loops', async () => {
      const top = await mk('Standalone');
      await alice
        .patch(`/categories/${top.id}/move`, { parentId: laptops.id })
        .expect(200);
      await alice
        .patch(`/categories/${top.id}/move`, { parentId: null })
        .expect(200);
      expect(
        (await alice.get(`/categories/${top.id}`).expect(200)).body.data
          .parentId,
      ).toBeNull();
      for (const parentId of [electronics.id, chain[4].id]) {
        const res = await alice
          .patch(`/categories/${electronics.id}/move`, { parentId })
          .expect(400);
        expect(res.body.error.code).toBe('CATEGORY_CYCLE');
      }
      await alice
        .patch(`/categories/${electronics.id}/move`, {
          parentId: electronics.id,
        })
        .expect(400);
      await alice.delete(`/categories/${top.id}`).expect(200);
      expect(names(await tree())).toContain(
        'Electronics(Mobiles(Android(Samsung(Galaxy(Ultra(Pro))))),Laptops)',
      );
    });
  });

  describe('3. products in several categories', () => {
    it('puts a product in three nested categories with a main one, and lists it everywhere it belongs', async () => {
      const galaxy = await mkProduct('Samsung Galaxy', {
        sku: 'SG-1',
        price: '250',
        status: 'active',
        quantity: 10,
      });
      await alice
        .put(`/products/${galaxy}/categories`, {
          categoryIds: [electronics.id, mobiles.id, chain[0].id],
          primaryCategoryId: chain[0].id,
        })
        .expect(200);
      expect((await detail(galaxy)).categoryId).toBe(chain[0].id);
      expect((await listing(chain[0].id)).data.map((i) => i.name)).toContain(
        'Samsung Galaxy',
      );
      expect((await listing(electronics.id)).data.map((i) => i.name)).toContain(
        'Samsung Galaxy',
      );
    });

    it('adds products in bulk, removes some, and reads the counts', async () => {
      const ids = [
        await mkProduct('Pixel Phone', {
          sku: 'PX-1',
          price: '600',
          status: 'active',
          quantity: 20,
        }),
        await mkProduct('Basic Phone', {
          sku: 'BP-2',
          price: '100',
          status: 'active',
          quantity: 2,
        }),
        await mkProduct('Gaming Laptop', {
          sku: 'GL-4',
          price: '1500',
          status: 'active',
          quantity: 8,
        }),
        await mkProduct('Draft Tablet', {
          sku: 'DT-5',
          price: '300',
          status: 'draft',
          quantity: 0,
        }),
      ];
      const added = await alice
        .post('/products/bulk-categories', {
          productIds: ids.slice(0, 2),
          categoryIds: [mobiles.id],
        })
        .expect(200);
      expect(added.body.data).toMatchObject({
        mode: 'add',
        assignmentsAdded: 2,
      });
      await alice
        .post('/products/bulk-categories', {
          productIds: [ids[2]],
          categoryIds: [laptops.id],
        })
        .expect(200);
      await alice
        .post('/products/bulk-categories', {
          productIds: [ids[3]],
          categoryIds: [laptops.id, mobiles.id],
        })
        .expect(200);
      const removed = await alice
        .post('/products/bulk-categories', {
          productIds: [ids[3]],
          categoryIds: [mobiles.id],
          mode: 'remove',
        })
        .expect(200);
      expect(removed.body.data).toMatchObject({
        mode: 'remove',
        assignmentsRemoved: 1,
      });
      expect(await cats(ids[3])).toEqual([laptops.id]);
      await alice
        .delete(
          `/products/${prod['Samsung Galaxy']}/categories/${electronics.id}`,
        )
        .expect(200);
      expect(await cats(prod['Samsung Galaxy'])).toHaveLength(2);
      // put it back for the listings below
      await alice
        .post(`/products/${prod['Samsung Galaxy']}/categories`, {
          categoryIds: [electronics.id],
        })
        .expect(201);
    });
  });

  describe('4. listing the products of a category', () => {
    it('lists direct products, and with descendants each product once, with exact counts', async () => {
      const direct = await listing(mobiles.id);
      expect(direct.data.map((i) => i.name).sort()).toEqual([
        'Basic Phone',
        'Pixel Phone',
        'Samsung Galaxy',
      ]);
      expect(direct.meta).toMatchObject({ total: 3, directCount: 3 });
      const deep = await listing(electronics.id, 'include_descendants=true');
      const names2 = deep.data.map((i) => i.name);
      expect(new Set(names2).size).toBe(names2.length);
      expect(names2).toEqual(
        expect.arrayContaining([
          'Samsung Galaxy',
          'Pixel Phone',
          'Gaming Laptop',
        ]),
      );
      expect(deep.meta.totalCount).toBe(deep.meta.total);
      expect(deep.data.find((i) => i.name === 'Gaming Laptop')?.isDirect).toBe(
        false,
      );
    });

    it('filters, sorts and pages on the server', async () => {
      const q = 'include_descendants=true';
      expect(
        (await listing(electronics.id, `${q}&search=phone&status=active`)).data
          .map((i) => i.name)
          .sort(),
      ).toEqual(['Basic Phone', 'Pixel Phone']);
      expect(
        (await listing(electronics.id, `${q}&sku=GL-`)).data.map((i) => i.name),
      ).toEqual(['Gaming Laptop']);
      expect(
        (
          await listing(electronics.id, `${q}&min_price=500&max_price=1000`)
        ).data.map((i) => i.name),
      ).toEqual(['Pixel Phone']);
      expect(
        (await listing(electronics.id, `${q}&stock_status=low`)).data.map(
          (i) => i.name,
        ),
      ).toEqual(['Basic Phone']);
      expect(
        (await listing(electronics.id, `${q}&status=draft`)).data.map(
          (i) => i.name,
        ),
      ).toEqual(['Draft Tablet']);
      const byPrice = await listing(
        electronics.id,
        `${q}&sort_by=price&sort_order=asc`,
      );
      const prices = byPrice.data.map((i) => i.name);
      expect(prices[0]).toBe('Basic Phone');
      expect(prices[prices.length - 1]).toBe('Gaming Laptop');
      const seen: string[] = [];
      for (let page = 1; page <= 3; page++)
        seen.push(
          ...(
            await listing(
              electronics.id,
              `${q}&limit=2&page=${page}&sort_by=name&sort_order=asc`,
            )
          ).data.map((i) => i.id),
        );
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen).toHaveLength((await listing(electronics.id, q)).meta.total);
    });
  });

  describe('5. authorization', () => {
    it('lets a read-only member look but not change, and keeps out a member without product access', async () => {
      await reader.get(`/categories/${electronics.id}/products`).expect(200);
      await reader.post('/categories', { name: 'No' }).expect(403);
      await reader
        .patch(`/categories/${electronics.id}/move`, { parentId: null })
        .expect(403);
      await reader
        .put(`/products/${prod['Pixel Phone']}/categories`, { categoryIds: [] })
        .expect(403);
      await reader.delete(`/categories/${mobiles.id}`).expect(403);
      await nobody.get('/categories/tree').expect(403);
      await bob.delete(`/categories/${mobiles.id}`).expect(404);
    });
  });

  describe('6. what shoppers and the existing product features see', () => {
    it('shows the main category on the public product, and keeps the existing product features working', async () => {
      const pub = (slug: string) =>
        anonymous(t).get(`/public/storefronts/alpha-shop/products/${slug}`);
      const galaxy = await detail(prod['Samsung Galaxy']);
      const res = await pub(galaxy.slug).expect(200);
      expect(JSON.stringify(res.body.data)).toContain('Android');
      // category_slug (migration 0078) names the same primary category as category_name
      const androidSlug = (
        await alice.get(`/categories/${chain[0].id}`).expect(200)
      ).body.data.slug as string;
      expect(res.body.data.product).toMatchObject({
        category_name: 'Android',
        category_slug: androidSlug,
      });
      // create, update (legacy categoryId), duplicate, delete: as before
      const legacy = await mkProduct('Legacy Product', {
        categoryId: laptops.id,
      });
      expect(await cats(legacy)).toEqual([laptops.id]);
      await alice
        .patch(`/products/${legacy}`, { categoryId: mobiles.id })
        .expect(200);
      expect(await cats(legacy)).toEqual([mobiles.id]);
      const copy = (
        await alice.post(`/products/${legacy}/duplicate`).expect(201)
      ).body.data.id as string;
      expect(await cats(copy)).toEqual([mobiles.id]);
      await alice.delete(`/products/${copy}`).expect(200);
      await alice.delete(`/products/${legacy}`).expect(200);
    });
  });

  describe('7. deleting a category without losing anything', () => {
    it('is refused while it has contents, says what they are, and moves them when told where', async () => {
      const refused = await alice
        .delete(`/categories/${chain[0].id}`)
        .expect(409);
      expect(refused.body.error.code).toBe('CATEGORY_HAS_DEPENDENCIES');
      const deps = (
        await alice.get(`/categories/${chain[0].id}/dependencies`).expect(200)
      ).body.data;
      expect(deps).toMatchObject({ childCount: 1, productCount: 1 });

      // Samsung and everything below move up into Mobiles; the product moves to Mobiles too.
      const res = await alice
        .delete(
          `/categories/${chain[0].id}?childrenTo=${mobiles.id}&productsTo=${mobiles.id}`,
        )
        .expect(200);
      expect(res.body.data).toMatchObject({
        movedChildren: 1,
        movedProducts: 1,
      });
      await alice.get(`/categories/${chain[0].id}`).expect(404);
      expect(names(await tree(`?rootId=${mobiles.id}`))).toBe(
        'Mobiles(Samsung(Galaxy(Ultra(Pro))))',
      );
      const galaxy = prod['Samsung Galaxy'];
      expect(await cats(galaxy)).not.toContain(chain[0].id);
      expect((await detail(galaxy)).categoryId).toBe(mobiles.id);
      // the shopper sees the new main category, and the product itself is intact
      const pub = await anonymous(t)
        .get(
          `/public/storefronts/alpha-shop/products/${(await detail(galaxy)).slug}`,
        )
        .expect(200);
      expect(JSON.stringify(pub.body.data)).toContain('Mobiles');
      expect(JSON.stringify(pub.body.data)).not.toContain(
        '"category_name":"Android"',
      );
    });

    it('detaches products only when told to, and an unknown product or category in a request changes nothing', async () => {
      const ultra = chain[3];
      const p = await mkProduct('Only In Ultra', { categoryId: ultra.id });
      await alice.delete(`/categories/${ultra.id}?childrenTo=root`).expect(409); // the product still needs a choice
      await alice
        .delete(
          `/categories/${ultra.id}?childrenTo=root&productsTo=${randomUUID()}`,
        )
        .expect(400);
      expect(await cats(p)).toEqual([ultra.id]);
      const done = await alice
        .delete(`/categories/${ultra.id}?childrenTo=root&productsTo=none`)
        .expect(200);
      expect(done.body.data).toMatchObject({
        movedChildren: 1,
        detachedProducts: 1,
        uncategorisedProducts: 1,
      });
      expect(await cats(p)).toEqual([]);
      expect((await detail(p)).categoryId).toBeNull();
      await alice.get(`/products/${p}`).expect(200);
      // Pro was a child of Ultra: now a top-level category
      expect(
        (await alice.get(`/categories/${chain[4].id}`).expect(200)).body.data
          .parentId,
      ).toBeNull();
    });
  });
});
