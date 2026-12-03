import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rowsOf } from '../src/database/database.service.js';
import { anonymous, as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type PublicNode = {
  id: string;
  parent_id: string | null;
  name: string;
  slug: string;
  description: string | null;
  image_path: string | null;
  display_order: number;
  product_count: number;
  depth: number;
  children: PublicNode[];
};
type Card = { name: string; slug: string };

/**
 * Shoppers browse the EXISTING category hierarchy (migration 0078): the active tree of one store, one category with its
 * active products, and the primary category's slug on the product page. Categories, assignments and products are created
 * through the admin API; only states the API cannot produce (a parent loop, an inactive store, a suspended organization)
 * are written directly.
 */
describe.skipIf(!migrationsAvailable)(
  'public category navigation (e2e)',
  () => {
    let t: TestApp;
    let w: World;
    let alice: Client; // owner of A, store "alpha-shop"
    let bob: Client; // owner of B, store "beta-shop"
    const cat: Record<string, string> = {}; // alpha category ids by slug
    const prod: Record<string, string> = {}; // alpha product ids by name

    const mk = async (
      client: Client,
      name: string,
      slug: string,
      parentId: string | null = null,
      extra: object = {},
    ) =>
      (
        await client
          .post('/categories', { name, slug, parentId, ...extra })
          .expect(201)
      ).body.data.id as string;
    const mkProduct = async (client: Client, name: string, body: object = {}) =>
      (
        await client
          .post('/products', { name, price: '100', status: 'active', ...body })
          .expect(201)
      ).body.data.id as string;
    const tree = async (store: string) =>
      (
        await anonymous(t)
          .get(`/public/storefronts/${store}/categories`)
          .expect(200)
      ).body.data as PublicNode[];
    const category = (store: string, slug: string) =>
      anonymous(t).get(`/public/storefronts/${store}/categories/${slug}`);
    const cards = async (store: string, slug: string) =>
      (
        (await category(store, slug).expect(200)).body.data.products as Card[]
      ).map((p) => p.name);
    const flat = (nodes: PublicNode[]): PublicNode[] =>
      nodes.flatMap((n) => [n, ...flat(n.children)]);
    const shape = (nodes: PublicNode[]): string =>
      nodes
        .map((n) =>
          n.children.length ? `${n.name}(${shape(n.children)})` : n.name,
        )
        .join(',');
    const publicProduct = async (
      store: string,
      productId: string,
      client: Client,
    ) => {
      const slug = (await client.get(`/products/${productId}`).expect(200)).body
        .data.slug as string;
      return (
        await anonymous(t)
          .get(`/public/storefronts/${store}/products/${slug}`)
          .expect(200)
      ).body.data;
    };

    beforeAll(async () => {
      const db = await createTestDb();
      w = await seedWorld(db);
      t = await createTestApp(db);
      alice = await as(t, w.alice);
      bob = await as(t, w.bob);

      // Brand -> vehicle -> variant -> parts category -> one deeper level. Mahindra sorts first by display order; Access and
      // Burgman share display order 0, so they sort by name.
      cat.suzuki = await mk(alice, 'Suzuki', 'suzuki', null, {
        displayOrder: 1,
      });
      cat.mahindra = await mk(alice, 'Mahindra', 'mahindra', null, {
        displayOrder: 0,
      });
      cat.burgman = await mk(alice, 'Burgman', 'burgman', cat.suzuki, {
        displayOrder: 0,
      });
      cat.access = await mk(alice, 'Access', 'access', cat.suzuki, {
        displayOrder: 0,
      });
      cat['access-bs4'] = await mk(alice, 'BS4', 'access-bs4', cat.access);
      cat['access-bs4-engine-parts'] = await mk(
        alice,
        'Engine Parts',
        'access-bs4-engine-parts',
        cat['access-bs4'],
        { description: 'Engine parts for the Access BS4.' },
      );
      cat['access-bs4-pistons'] = await mk(
        alice,
        'Pistons',
        'access-bs4-pistons',
        cat['access-bs4-engine-parts'],
      );
      // An inactive variant: it and the (active) parts category below it are hidden.
      cat['access-bs3'] = await mk(alice, 'BS3', 'access-bs3', cat.access, {
        isActive: false,
      });
      cat['access-bs3-engine-parts'] = await mk(
        alice,
        'Engine Parts',
        'access-bs3-engine-parts',
        cat['access-bs3'],
      );
      cat['burgman-new'] = await mk(alice, 'New', 'burgman-new', cat.burgman);
      cat['burgman-new-engine-parts'] = await mk(
        alice,
        'Engine Parts',
        'burgman-new-engine-parts',
        cat['burgman-new'],
      );
      // An inactive leaf.
      cat['burgman-old'] = await mk(alice, 'Old', 'burgman-old', cat.burgman, {
        isActive: false,
      });
      cat.gusto = await mk(alice, 'Gusto', 'gusto', cat.mahindra);

      // Air Filter fits two variants (primary: Access BS4); a draft is assigned too and must stay hidden.
      prod['Air Filter'] = await mkProduct(alice, 'Air Filter', {
        categoryId: cat['access-bs4-engine-parts'],
      });
      await alice
        .put(`/products/${prod['Air Filter']}/categories`, {
          categoryIds: [
            cat['access-bs4-engine-parts'],
            cat['burgman-new-engine-parts'],
          ],
          primaryCategoryId: cat['access-bs4-engine-parts'],
        })
        .expect(200);
      prod['Piston Ring'] = await mkProduct(alice, 'Piston Ring', {
        categoryId: cat['access-bs4-engine-parts'],
      });
      prod['Draft Gasket'] = await mkProduct(alice, 'Draft Gasket', {
        status: 'draft',
        categoryId: cat['access-bs4-engine-parts'],
      });
      prod['Hidden Cable'] = await mkProduct(alice, 'Hidden Cable', {
        categoryId: cat['access-bs3-engine-parts'],
      });
      prod['Clutch Plate'] = await mkProduct(alice, 'Clutch Plate');
    });
    afterAll(async () => {
      await t?.close();
      await t?.db.close();
    });

    describe('the category tree', () => {
      it('is an empty list for a store without categories', async () => {
        expect(await tree('beta-shop')).toEqual([]);
      });

      it('nests the active categories at every depth, in display order and then by name', async () => {
        expect(shape(await tree('alpha-shop'))).toBe(
          'Mahindra(Gusto),Suzuki(Access(BS4(Engine Parts(Pistons))),Burgman(New(Engine Parts)))',
        );
        const nodes = flat(await tree('alpha-shop'));
        const bySlug = Object.fromEntries(nodes.map((n) => [n.slug, n]));
        expect(bySlug['access-bs4-pistons']).toMatchObject({
          depth: 5,
          parent_id: cat['access-bs4-engine-parts'],
        });
        expect(bySlug.suzuki).toMatchObject({
          depth: 1,
          parent_id: null,
          display_order: 1,
        });
        expect(Object.keys(bySlug.suzuki).sort()).toEqual(
          [
            'children',
            'depth',
            'description',
            'display_order',
            'id',
            'image_path',
            'name',
            'parent_id',
            'product_count',
            'slug',
          ].sort(),
        );
      });

      it('counts only active products assigned directly to each category', async () => {
        const bySlug = Object.fromEntries(
          flat(await tree('alpha-shop')).map((n) => [n.slug, n.product_count]),
        );
        expect(bySlug['access-bs4-engine-parts']).toBe(2); // Air Filter, Piston Ring; not the draft
        expect(bySlug['burgman-new-engine-parts']).toBe(1); // Air Filter, a second assignment
        expect(bySlug['access-bs4-pistons']).toBe(0);
        expect(bySlug.access).toBe(0); // not the total of its subcategories
      });

      it('hides inactive categories together with everything below them', async () => {
        const slugs = flat(await tree('alpha-shop')).map((n) => n.slug);
        expect(slugs).not.toContain('access-bs3');
        expect(slugs).not.toContain('access-bs3-engine-parts');
        expect(slugs).not.toContain('burgman-old');
      });

      it('survives a parent loop written directly to the database and never shows it', async () => {
        const a = await mk(alice, 'Loop A', 'loop-a');
        const b = await mk(alice, 'Loop B', 'loop-b', a);
        await mk(alice, 'Below Loop', 'below-loop', b);
        await t.db.asOwner((pg) =>
          pg.query('update categories set parent_id = $1 where id = $2', [
            b,
            a,
          ]),
        );
        const slugs = flat(await tree('alpha-shop')).map((n) => n.slug);
        expect(slugs).not.toContain('loop-a');
        expect(slugs).not.toContain('loop-b');
        expect(slugs).not.toContain('below-loop');
        for (const slug of ['loop-a', 'loop-b', 'below-loop']) {
          const res = await category('alpha-shop', slug).expect(404);
          expect(res.body.error.code).toBe('CATEGORY_NOT_FOUND');
        }
        // the rest of the tree is untouched
        expect(slugs).toContain('access-bs4-pistons');
      });
    });

    describe('one category', () => {
      it('returns the category and its active products as cards, by name', async () => {
        const res = await category(
          'alpha-shop',
          'access-bs4-engine-parts',
        ).expect(200);
        expect(res.body.data.category).toEqual({
          id: cat['access-bs4-engine-parts'],
          name: 'Engine Parts',
          slug: 'access-bs4-engine-parts',
          description: 'Engine parts for the Access BS4.',
          image_path: null,
        });
        expect(res.body.data.store).toMatchObject({ slug: 'alpha-shop' });
        const products = res.body.data.products as Record<string, unknown>[];
        expect(products.map((p) => p.name)).toEqual([
          'Air Filter',
          'Piston Ring',
        ]);
        expect(Object.keys(products[0]).sort()).toEqual(
          [
            'available',
            'compare_at_price_minor',
            'image_path',
            'name',
            'price_minor',
            'short_description',
            'slug',
          ].sort(),
        );
        expect(res.body.data).not.toHaveProperty('children');
      });

      it('lists a product assigned to several categories once in each, without moving its primary category', async () => {
        expect(await cards('alpha-shop', 'burgman-new-engine-parts')).toEqual([
          'Air Filter',
        ]);
        expect(await cards('alpha-shop', 'access-bs4-engine-parts')).toEqual([
          'Air Filter',
          'Piston Ring',
        ]);
        expect(
          (await alice.get(`/products/${prod['Air Filter']}`).expect(200)).body
            .data.categoryId,
        ).toBe(cat['access-bs4-engine-parts']);
      });

      it('returns an empty product list for a category without products', async () => {
        expect(await cards('alpha-shop', 'access-bs4-pistons')).toEqual([]);
        expect(await cards('alpha-shop', 'suzuki')).toEqual([]);
      });

      it('is CATEGORY_NOT_FOUND when unknown, inactive or below an inactive category', async () => {
        for (const slug of [
          'no-such-category',
          'burgman-old',
          'access-bs3',
          'access-bs3-engine-parts',
        ]) {
          const res = await category('alpha-shop', slug).expect(404);
          expect(res.body.error.code).toBe('CATEGORY_NOT_FOUND');
        }
      });
    });

    describe('the public product', () => {
      it('adds category_slug for the primary category and keeps every existing field', async () => {
        const data = await publicProduct(
          'alpha-shop',
          prod['Air Filter'],
          alice,
        );
        expect(Object.keys(data).sort()).toEqual(
          [
            'images',
            'options',
            'presentation',
            'product',
            'related',
            'store',
            'variants',
          ].sort(),
        );
        expect(Object.keys(data.product).sort()).toEqual(
          [
            'available',
            'category_name',
            'category_slug',
            'compare_at_price_minor',
            'description',
            'has_variants',
            'name',
            'price_minor',
            'product_type',
            'short_description',
            'sku',
            'slug',
          ].sort(),
        );
        expect(data.product).toMatchObject({
          category_name: 'Engine Parts',
          category_slug: 'access-bs4-engine-parts',
        });
      });

      it('has a null category_slug when the product has no primary category', async () => {
        const data = await publicProduct(
          'alpha-shop',
          prod['Clutch Plate'],
          alice,
        );
        expect(data.product).toMatchObject({
          category_name: null,
          category_slug: null,
        });
      });
    });

    describe('store and organization isolation', () => {
      it('shows each store only its own categories and products, even with the same category slug', async () => {
        const secret = await mk(bob, 'Beta Secret', 'beta-secret');
        const sameSlug = await mk(
          bob,
          'Beta Engine Parts',
          'access-bs4-engine-parts',
        );
        await mkProduct(bob, 'Beta Widget', { categoryId: sameSlug });
        await mkProduct(bob, 'Beta Hidden', { categoryId: secret });

        expect(shape(await tree('beta-shop'))).toBe(
          'Beta Engine Parts,Beta Secret',
        );
        const alphaNames = flat(await tree('alpha-shop')).map((n) => n.name);
        expect(alphaNames).not.toContain('Beta Secret');
        expect(alphaNames).not.toContain('Beta Engine Parts');

        expect(await cards('alpha-shop', 'access-bs4-engine-parts')).toEqual([
          'Air Filter',
          'Piston Ring',
        ]);
        expect(await cards('beta-shop', 'access-bs4-engine-parts')).toEqual([
          'Beta Widget',
        ]);
        const res = await category('alpha-shop', 'beta-secret').expect(404);
        expect(res.body.error.code).toBe('CATEGORY_NOT_FOUND');
        const back = await category('beta-shop', 'suzuki').expect(404);
        expect(back.body.error.code).toBe('CATEGORY_NOT_FOUND');
      });

      it('is STORE_NOT_FOUND for unknown, inactive and suspended stores', async () => {
        const expectStoreNotFound = async (store: string) => {
          for (const url of [
            `/public/storefronts/${store}/categories`,
            `/public/storefronts/${store}/categories/beta-secret`,
          ]) {
            const res = await anonymous(t).get(url).expect(404);
            expect(res.body.error.code).toBe('STORE_NOT_FOUND');
          }
        };
        await expectStoreNotFound('no-such-shop');

        await t.db.asOwner((pg) =>
          pg.query(
            "update stores set status = 'inactive' where tenant_id = $1",
            [w.tenantB],
          ),
        );
        try {
          await expectStoreNotFound('beta-shop');
        } finally {
          await t.db.asOwner((pg) =>
            pg.query(
              "update stores set status = 'active' where tenant_id = $1",
              [w.tenantB],
            ),
          );
        }

        await t.db.asOwner((pg) =>
          pg.query("update tenants set status = 'suspended' where id = $1", [
            w.tenantB,
          ]),
        );
        try {
          await expectStoreNotFound('beta-shop');
        } finally {
          await t.db.asOwner((pg) =>
            pg.query("update tenants set status = 'active' where id = $1", [
              w.tenantB,
            ]),
          );
        }
        // back to normal once reactivated
        expect(await cards('beta-shop', 'beta-secret')).toEqual([
          'Beta Hidden',
        ]);
      });
    });

    describe('database security', () => {
      it('defines the public functions as SECURITY DEFINER with an empty search_path, callable by authenticated but not anon', async () => {
        const rows = await t.db.asOwner(
          async (pg) =>
            (
              await pg.query<{
                proname: string;
                secdef: boolean;
                volatile: string;
                config: string[] | null;
                anon: boolean;
                authenticated: boolean;
                everyone: boolean;
              }>(
                `select p.proname, p.prosecdef as secdef, p.provolatile as volatile, p.proconfig as config,
                        has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
                        has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
                        exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as everyone
                   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public'
                    and p.proname in ('get_public_categories', 'get_public_category', 'get_public_product')
                  order by p.proname`,
              )
            ).rows,
        );
        expect(rows.map((r) => r.proname)).toEqual([
          'get_public_categories',
          'get_public_category',
          'get_public_product',
        ]);
        for (const r of rows) {
          expect(r).toMatchObject({
            secdef: true,
            volatile: 's',
            anon: false,
            authenticated: true,
            everyone: false,
          });
          expect(r.config).toContain('search_path=""');
        }
      });

      it('still hides the category tables themselves from a caller without identity', async () => {
        const counts = await t.db.service.withPublic(async (tx) =>
          rowsOf<{ categories: number; assignments: number }>(
            await tx.execute(
              sql`select (select count(*)::int from public.categories) as categories,
                         (select count(*)::int from public.product_categories) as assignments`,
            ),
          ),
        );
        expect(counts[0]).toEqual({ categories: 0, assignments: 0 });
      });
    });
  },
);
