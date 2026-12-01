import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type Item = {
  id: string;
  name: string;
  sku: string | null;
  priceMinor: number;
  stock: number;
  status: string;
  isDirect: boolean;
  categoryName: string | null;
};
type Meta = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  directCount: number;
  totalCount: number;
};

/**
 * The products of a category: direct and with descendants, one row per product, filters, sorting, paging and counts.
 *
 *   Electronics
 *   ├─ Mobiles
 *   │   └─ Android
 *   └─ Laptops
 */
describe.skipIf(!migrationsAvailable)('category products (e2e)', () => {
  let t: TestApp;
  let w: World;
  let alice: Client;
  let bob: Client;
  let reader: Client;
  let nobody: Client;

  let electronics: string;
  let mobiles: string;
  let android: string;
  let laptops: string;
  let other: string;

  // name -> id of the products of the fixture
  const p: Record<string, string> = {};

  beforeAll(async () => {
    const db = await createTestDb();
    w = await seedWorld(db);
    t = await createTestApp(db);
    alice = await as(t, w.alice);
    bob = await as(t, w.bob);
    reader = await as(t, w.members.reader, w.tenantA);
    nobody = await as(t, w.members.nothing, w.tenantA);

    electronics = await cat('Electronics');
    mobiles = await cat('Mobiles', electronics);
    android = await cat('Android', mobiles);
    laptops = await cat('Laptops', electronics);
    other = await cat('Other');

    // name: [price, sku, quantity, status, extra, categories]
    await product('Pixel Phone', '600', 'PX-1', 20, 'active', {}, [android]);
    await product('Basic Phone', '100', 'BP-2', 2, 'active', {}, [mobiles]);
    await product('Electronics Guide', '15.50', 'EG-3', 0, 'draft', {}, [
      electronics,
    ]);
    await product('Gaming Laptop', '1500', 'GL-4', 8, 'active', {}, [
      laptops,
      android,
    ]);
    await product(
      'Rugged Phone',
      '300',
      undefined,
      0,
      'active',
      {
        options: [{ name: 'Size', values: ['S', 'L'] }],
        variants: [
          { options: { Size: 'S' }, price: '300', quantity: 3, sku: 'RUG-S' },
          { options: { Size: 'L' }, price: '320', quantity: 4, sku: 'RUG-L' },
        ],
      },
      [mobiles, android],
    );
    await product(
      'Untracked Service',
      '50',
      'SV-6',
      1,
      'active',
      { trackInventory: false },
      [android],
    );
    await product('Outside Item', '10', 'OUT-7', 5, 'active', {}, [other]);
  });
  afterAll(async () => {
    await t?.close();
    await t?.db.close();
  });

  async function cat(
    name: string,
    parentId: string | null = null,
    client: Client = alice,
  ) {
    return (await client.post('/categories', { name, parentId }).expect(201))
      .body.data.id as string;
  }
  async function product(
    name: string,
    price: string,
    sku: string | undefined,
    quantity: number,
    status: string,
    extra: object,
    categories: string[],
    client: Client = alice,
  ) {
    const id = (
      await client
        .post('/products', { name, price, sku, quantity, status, ...extra })
        .expect(201)
    ).body.data.id as string;
    p[name] = id;
    if (categories.length)
      await client
        .put(`/products/${id}/categories`, { categoryIds: categories })
        .expect(200);
    return id;
  }

  const get = (id: string, query = '', client: Client = alice) =>
    client.get(`/categories/${id}/products${query ? `?${query}` : ''}`);
  const items = async (id: string, query = '', client: Client = alice) =>
    (await get(id, query, client).expect(200)).body.data as Item[];
  const names = async (id: string, query = '') =>
    (await items(id, query)).map((i) => i.name);
  const sorted = (a: string[]) => [...a].sort();
  const meta = async (id: string, query = '') =>
    (await get(id, query).expect(200)).body.meta as Meta;

  describe('direct and descendant listing', () => {
    it('lists only the products assigned to the category itself by default', async () => {
      expect(sorted(await names(electronics))).toEqual(['Electronics Guide']);
      expect(sorted(await names(mobiles))).toEqual([
        'Basic Phone',
        'Rugged Phone',
      ]);
      expect(sorted(await names(android))).toEqual([
        'Gaming Laptop',
        'Pixel Phone',
        'Rugged Phone',
        'Untracked Service',
      ]);
      expect(sorted(await names(laptops))).toEqual(['Gaming Laptop']);
      expect(await names(electronics, 'include_descendants=false')).toEqual([
        'Electronics Guide',
      ]);
    });

    it('includes every category below it, at any depth, with include_descendants=true', async () => {
      expect(
        sorted(await names(electronics, 'include_descendants=true')),
      ).toEqual([
        'Basic Phone',
        'Electronics Guide',
        'Gaming Laptop',
        'Pixel Phone',
        'Rugged Phone',
        'Untracked Service',
      ]);
      expect(sorted(await names(mobiles, 'include_descendants=true'))).toEqual([
        'Basic Phone',
        'Gaming Laptop',
        'Pixel Phone',
        'Rugged Phone',
        'Untracked Service',
      ]);
      // A leaf has nothing below it.
      expect(sorted(await names(android, 'include_descendants=true'))).toEqual(
        sorted(await names(android)),
      );
    });

    it('lists a product once even when it is in several of the categories', async () => {
      const all = await items(electronics, 'include_descendants=true');
      // Gaming Laptop is in Laptops and Android, Rugged Phone in Mobiles and Android: both are inside Electronics.
      expect(all.filter((i) => i.name === 'Gaming Laptop')).toHaveLength(1);
      expect(all.filter((i) => i.name === 'Rugged Phone')).toHaveLength(1);
      expect(new Set(all.map((i) => i.id)).size).toBe(all.length);
      expect((await meta(electronics, 'include_descendants=true')).total).toBe(
        6,
      );
    });

    it('marks products that are in the category itself (isDirect)', async () => {
      const all = await items(
        mobiles,
        'include_descendants=true&sort_by=name&sort_order=asc',
      );
      expect(all.map((i) => [i.name, i.isDirect])).toEqual([
        ['Basic Phone', true],
        ['Gaming Laptop', false],
        ['Pixel Phone', false],
        ['Rugged Phone', true],
        ['Untracked Service', false],
      ]);
    });

    it('never lists products of other categories, and follows assignment changes', async () => {
      expect(await names(other, 'include_descendants=true')).toEqual([
        'Outside Item',
      ]);
      expect(
        await names(electronics, 'include_descendants=true'),
      ).not.toContain('Outside Item');
      const temp = await product('Temp Item', '5', 'TMP-9', 1, 'active', {}, [
        laptops,
      ]);
      expect(await names(laptops)).toContain('Temp Item');
      await alice.delete(`/products/${temp}/categories/${laptops}`).expect(200);
      expect(await names(laptops)).not.toContain('Temp Item');
      await alice.delete(`/products/${temp}`).expect(200);
    });

    it('includes inactive categories, inactive descendants and draft products (the admin view)', async () => {
      await alice
        .patch(`/categories/${mobiles}`, { isActive: false })
        .expect(200);
      expect(await names(electronics, 'include_descendants=true')).toContain(
        'Basic Phone',
      );
      await alice
        .patch(`/categories/${mobiles}`, { isActive: true })
        .expect(200);
      expect(await names(electronics, 'include_descendants=true')).toContain(
        'Electronics Guide',
      );
    });

    it('follows a very deep chain (60 levels) and survives a loop left by direct database edits', async () => {
      let parent: string | null = null;
      let top = '';
      for (let i = 1; i <= 60; i++) {
        parent = await cat(`Deep ${i}`, parent);
        if (i === 1) top = parent;
      }
      await product('Deep Item', '9', 'DEEP-1', 1, 'active', {}, [parent!]);
      expect(await names(top)).toEqual([]);
      expect(await names(top, 'include_descendants=true')).toEqual([
        'Deep Item',
      ]);

      const x = await cat('Loop X');
      const y = await cat('Loop Y', x);
      await product('Loop Item X', '9', 'LX-1', 1, 'active', {}, [x]);
      await product('Loop Item Y', '9', 'LY-1', 1, 'active', {}, [y]);
      await t.db.asOwner((pg) =>
        pg.query('update categories set parent_id = $1 where id = $2', [y, x]),
      );
      expect(sorted(await names(x, 'include_descendants=true'))).toEqual([
        'Loop Item X',
        'Loop Item Y',
      ]);
    });
  });

  describe('counts', () => {
    it('reports the direct and the total number of products in meta', async () => {
      expect(await meta(electronics)).toMatchObject({
        directCount: 1,
        totalCount: 6,
      });
      expect(await meta(mobiles)).toMatchObject({
        directCount: 2,
        totalCount: 5,
      });
      expect(await meta(android)).toMatchObject({
        directCount: 4,
        totalCount: 4,
      });
      expect(await meta(laptops)).toMatchObject({
        directCount: 1,
        totalCount: 1,
      });
    });

    it('keeps the two counts the same whatever the filters, the page and include_descendants', async () => {
      const filtered = await meta(
        electronics,
        'include_descendants=true&status=draft&limit=1&page=1',
      );
      expect(filtered).toMatchObject({
        total: 1,
        directCount: 1,
        totalCount: 6,
        page: 1,
        limit: 1,
      });
      expect(await meta(electronics, 'search=nothing-matches')).toMatchObject({
        total: 0,
        directCount: 1,
        totalCount: 6,
      });
    });

    it('matches the product count of the category and the tree', async () => {
      const one = (await alice.get(`/categories/${mobiles}`).expect(200)).body
        .data;
      expect(one.productCount).toBe((await meta(mobiles)).directCount);
    });
  });

  describe('filters', () => {
    it('searches the name and the product SKU', async () => {
      expect(
        sorted(
          await names(electronics, 'include_descendants=true&search=phone'),
        ),
      ).toEqual(['Basic Phone', 'Pixel Phone', 'Rugged Phone']);
      expect(
        await names(electronics, 'include_descendants=true&search=eg-3'),
      ).toEqual(['Electronics Guide']);
      expect(
        await names(electronics, 'include_descendants=true&search=%25'),
      ).toEqual([]);
    });

    it('searches by SKU, including the SKU of a variant, and matches wildcards literally', async () => {
      const d = 'include_descendants=true';
      expect(await names(electronics, `${d}&sku=px`)).toEqual(['Pixel Phone']);
      expect(await names(electronics, `${d}&sku=-4`)).toEqual([
        'Gaming Laptop',
      ]);
      // Rugged Phone has no product SKU: it is found through its variants.
      expect(await names(electronics, `${d}&sku=rug-s`)).toEqual([
        'Rugged Phone',
      ]);
      expect(await names(electronics, `${d}&sku=RUG`)).toEqual([
        'Rugged Phone',
      ]);
      expect(await names(electronics, `${d}&sku=%25`)).toEqual([]);
      expect(await names(electronics, `${d}&sku=_`)).toEqual([]);
      expect(await names(electronics, `${d}&sku=zzz`)).toEqual([]);
    });

    it('filters by status', async () => {
      const d = 'include_descendants=true';
      expect(await names(electronics, `${d}&status=draft`)).toEqual([
        'Electronics Guide',
      ]);
      expect(
        sorted(await names(electronics, `${d}&status=active`)),
      ).toHaveLength(5);
      expect(sorted(await names(electronics, `${d}&status=all`))).toHaveLength(
        6,
      );
    });

    it('filters by stock status like the product list does', async () => {
      const d = 'include_descendants=true';
      expect(sorted(await names(electronics, `${d}&stock_status=in`))).toEqual([
        'Gaming Laptop',
        'Pixel Phone',
        'Rugged Phone',
      ]);
      expect(await names(electronics, `${d}&stock_status=low`)).toEqual([
        'Basic Phone',
      ]);
      expect(await names(electronics, `${d}&stock_status=out`)).toEqual([
        'Electronics Guide',
      ]);
      expect(await names(electronics, `${d}&stock_status=untracked`)).toEqual([
        'Untracked Service',
      ]);
      expect(await names(electronics, `${d}&stock_status=all`)).toHaveLength(6);
      // The variants of Rugged Phone add up to 7.
      const rugged = (await items(electronics, `${d}&search=rugged`))[0];
      expect(rugged.stock).toBe(7);
    });

    it('filters by price, both ends included, in the store currency', async () => {
      const d = 'include_descendants=true&sort_by=price&sort_order=asc';
      expect(
        await names(electronics, `${d}&min_price=100&max_price=600`),
      ).toEqual(['Basic Phone', 'Rugged Phone', 'Pixel Phone']);
      expect(await names(electronics, `${d}&min_price=600`)).toEqual([
        'Pixel Phone',
        'Gaming Laptop',
      ]);
      expect(await names(electronics, `${d}&max_price=50`)).toEqual([
        'Electronics Guide',
        'Untracked Service',
      ]);
      expect(
        await names(electronics, `${d}&min_price=15.50&max_price=15.5`),
      ).toEqual(['Electronics Guide']);
      expect(await names(electronics, `${d}&min_price=1501`)).toEqual([]);
    });

    it('combines filters', async () => {
      expect(
        await names(
          electronics,
          'include_descendants=true&search=phone&stock_status=in&min_price=500&status=active',
        ),
      ).toEqual(['Pixel Phone']);
    });

    it('rejects bad prices', async () => {
      const bad = async (q: string, code: string) =>
        expect((await get(electronics, q).expect(400)).body.error.code).toBe(
          code,
        );
      await bad('min_price=20&max_price=10', 'PRICE_RANGE_INVALID');
      await bad('min_price=1.999', 'INVALID_AMOUNT');
      await get(electronics, 'min_price=abc').expect(400);
      await get(electronics, 'max_price=-5').expect(400);
      await get(electronics, 'min_price=1e3').expect(400);
      await get(electronics, 'max_price=1234567890123').expect(400);
    });
  });

  describe('sorting', () => {
    const d = 'include_descendants=true';
    it('sorts by name', async () => {
      expect(
        await names(electronics, `${d}&sort_by=name&sort_order=asc`),
      ).toEqual([
        'Basic Phone',
        'Electronics Guide',
        'Gaming Laptop',
        'Pixel Phone',
        'Rugged Phone',
        'Untracked Service',
      ]);
      expect(
        (await names(electronics, `${d}&sort_by=name&sort_order=desc`))[0],
      ).toBe('Untracked Service');
    });

    it('sorts by price', async () => {
      expect(
        await names(electronics, `${d}&sort_by=price&sort_order=asc`),
      ).toEqual([
        'Electronics Guide',
        'Untracked Service',
        'Basic Phone',
        'Rugged Phone',
        'Pixel Phone',
        'Gaming Laptop',
      ]);
      expect(
        (await names(electronics, `${d}&sort_by=price&sort_order=desc`))[0],
      ).toBe('Gaming Laptop');
    });

    it('sorts by SKU with products without a SKU always last', async () => {
      expect(
        await names(electronics, `${d}&sort_by=sku&sort_order=asc`),
      ).toEqual([
        'Basic Phone',
        'Electronics Guide',
        'Gaming Laptop',
        'Pixel Phone',
        'Untracked Service',
        'Rugged Phone',
      ]);
      expect(
        await names(electronics, `${d}&sort_by=sku&sort_order=desc`),
      ).toEqual([
        'Untracked Service',
        'Pixel Phone',
        'Gaming Laptop',
        'Electronics Guide',
        'Basic Phone',
        'Rugged Phone',
      ]);
    });

    it('sorts by stock, using the variant total for products with variants', async () => {
      expect(
        await names(electronics, `${d}&sort_by=stock&sort_order=asc`),
      ).toEqual([
        'Electronics Guide',
        'Untracked Service',
        'Basic Phone',
        'Rugged Phone',
        'Gaming Laptop',
        'Pixel Phone',
      ]);
      expect(
        (await names(electronics, `${d}&sort_by=stock&sort_order=desc`))[0],
      ).toBe('Pixel Phone');
    });

    it('sorts by creation time, newest first by default', async () => {
      const newest = await names(electronics, d);
      expect(newest[0]).toBe('Untracked Service');
      expect(newest[newest.length - 1]).toBe('Pixel Phone');
      expect(
        (await names(electronics, `${d}&sort_by=createdAt&sort_order=asc`))[0],
      ).toBe('Pixel Phone');
    });

    it('rejects an unknown sort key or direction', async () => {
      await get(electronics, 'sort_by=priceMinor').expect(400);
      await get(electronics, 'sort_by=stock_status').expect(400);
      await get(electronics, 'sort_order=up').expect(400);
    });
  });

  describe('pagination', () => {
    const d = 'include_descendants=true&sort_by=name&sort_order=asc';

    it('returns one page at a time with the same total on every page', async () => {
      const page1 = await get(electronics, `${d}&limit=4&page=1`).expect(200);
      const page2 = await get(electronics, `${d}&limit=4&page=2`).expect(200);
      const page3 = await get(electronics, `${d}&limit=4&page=3`).expect(200);
      expect(page1.body.data).toHaveLength(4);
      expect(page2.body.data).toHaveLength(2);
      expect(page3.body.data).toEqual([]);
      for (const r of [page1, page2, page3])
        expect(r.body.meta).toMatchObject({
          total: 6,
          limit: 4,
          totalPages: 2,
          directCount: 1,
          totalCount: 6,
        });
      expect(page1.body.meta.page).toBe(1);
      expect(page3.body.meta.page).toBe(3);
    });

    it('shows every product exactly once across the pages', async () => {
      const seen: string[] = [];
      for (let page = 1; page <= 3; page++)
        seen.push(
          ...(await items(electronics, `${d}&limit=2&page=${page}`)).map(
            (i) => i.id,
          ),
        );
      expect(seen).toHaveLength(6);
      expect(new Set(seen).size).toBe(6);
      expect(sorted(seen)).toEqual(
        sorted(
          [
            'Pixel Phone',
            'Basic Phone',
            'Electronics Guide',
            'Gaming Laptop',
            'Rugged Phone',
            'Untracked Service',
          ].map((n) => p[n]),
        ),
      );
    });

    it('keeps the order stable between pages when the sort key has ties', async () => {
      const twin = await cat('Twins');
      for (let i = 0; i < 5; i++)
        await product('Twin', '10', `TW-${i}`, 1, 'active', {}, [twin]);
      const once: string[] = [];
      const again: string[] = [];
      for (let page = 1; page <= 5; page++) {
        once.push(
          ...(
            await items(
              twin,
              `sort_by=name&sort_order=asc&limit=1&page=${page}`,
            )
          ).map((i) => i.id),
        );
        again.push(
          ...(
            await items(
              twin,
              `sort_by=name&sort_order=asc&limit=1&page=${page}`,
            )
          ).map((i) => i.id),
        );
      }
      expect(new Set(once).size).toBe(5);
      expect(again).toEqual(once);
    });

    it('validates page and limit', async () => {
      await get(electronics, 'page=0').expect(400);
      await get(electronics, 'limit=0').expect(400);
      await get(electronics, 'limit=101').expect(400);
      await get(electronics, 'page=abc').expect(400);
      expect(
        (await get(electronics, 'limit=100').expect(200)).body.meta.limit,
      ).toBe(100);
    });
  });

  describe('response and validation', () => {
    it('returns the same fields as the product list plus isDirect', async () => {
      const one = (await items(android, 'search=pixel'))[0];
      expect(Object.keys(one).sort()).toEqual(
        [
          'categoryName',
          'createdAt',
          'hasVariants',
          'id',
          'imagePath',
          'isDirect',
          'lowStockThreshold',
          'name',
          'priceMinor',
          'sku',
          'slug',
          'status',
          'stock',
          'trackInventory',
          'updatedAt',
          'variantCount',
        ].sort(),
      );
      expect(one).toMatchObject({
        name: 'Pixel Phone',
        sku: 'PX-1',
        priceMinor: 60000,
        categoryName: 'Android',
        isDirect: true,
      });
      const listed = (await alice.get('/products?search=pixel').expect(200))
        .body.data[0];
      expect(listed).toMatchObject({
        id: one.id,
        priceMinor: one.priceMinor,
        stock: one.stock,
      });
    });

    it('rejects bad values and parameters that are not part of this endpoint', async () => {
      await get(electronics, 'include_descendants=maybe').expect(400);
      await get(electronics, 'status=archived').expect(400);
      await get(electronics, 'stock_status=plenty').expect(400);
      // The camelCase names of /products are not accepted here.
      await get(electronics, 'sortBy=name').expect(400);
      await get(electronics, 'includeDescendants=true').expect(400);
      await alice.get('/categories/not-a-uuid/products').expect(400);
    });

    it('treats empty optional values as not given', async () => {
      expect(
        await names(electronics, 'search=&sku=&min_price=&max_price='),
      ).toEqual(['Electronics Guide']);
    });
  });

  describe('permissions and isolation', () => {
    it('returns 404 for an unknown category and for a category of another organization', async () => {
      const res = await get(randomUUID()).expect(404);
      expect(res.body.error.code).toBe('CATEGORY_NOT_FOUND');
      const theirs = await cat('Bobs Category', null, bob);
      await get(theirs).expect(404);
      await get(electronics, '', bob).expect(404);
    });

    it('never lists products of another organization', async () => {
      const theirs = await cat('Bobs Phones', null, bob);
      await product(
        'Bobs Phone',
        '10',
        'BOB-1',
        1,
        'active',
        {},
        [theirs],
        bob,
      );
      expect(
        await names(electronics, 'include_descendants=true&search=bobs'),
      ).toEqual([]);
      expect((await items(theirs, '', bob)).map((i) => i.name)).toEqual([
        'Bobs Phone',
      ]);
    });

    it('lets a read-only member list, and refuses a member without Products access', async () => {
      expect((await items(electronics, '', reader)).length).toBe(1);
      await get(electronics, '', nobody).expect(403);
    });
  });
});
