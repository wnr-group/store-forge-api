import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestDb,
  MIGRATIONS_DIR,
  migrationsAvailable,
  type TestDb,
} from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

/**
 * Migration 0092 adds `category_slug` to get_public_product IN PLACE, for a database that never ran 0078 (the hosted one). It must add
 * exactly two insertions, keep `part_number`, every field and each tenant/store filter pair, keep the owner, privileges and security
 * attributes, change nothing when the key is already there, and refuse a function it cannot patch safely. The in-memory PGlite database
 * is migrated with the whole journal, rebuilt into the OLD hosted shape (no slug, with part_number), and the migration file is run on it.
 */
const FILE = resolve(MIGRATIONS_DIR, '0092_public_product_category_slug.sql');
const FN = 'public.get_public_product(text, text)';
const TENANT = 'tenant_id = v_store.tenant_id';
const STORE = 'store_id = v_store.id';
const SELECT_ITEM =
  /,\n\s+\(SELECT c\.slug FROM public\.categories c WHERE c\.id = p\.category_id AND c\.tenant_id = p\.tenant_id\) AS category_slug/;
const KEY_LINE = /\n\s+'category_slug', v_product\.category_slug,/;
const SELECT_ANCHOR =
  '(SELECT c.name FROM public.categories c WHERE c.id = p.category_id AND c.tenant_id = p.tenant_id) AS category_name\n  INTO v_product';
const KEY_ANCHOR = "'category_name', v_product.category_name,";

const statements = readFileSync(FILE, 'utf8')
  .split('--> statement-breakpoint')
  .map((s) => s.trim())
  .filter(Boolean);
const count = (text: string, part: string) => text.split(part).length - 1;

describe.skipIf(!migrationsAvailable)(
  'public product category_slug: migration 0092 (e2e)',
  () => {
    let db: TestDb;
    let w: World;
    let storeB2: string;
    let original: string; // the function as the journal leaves it (0078 + 0085)
    let old: string; // the hosted shape: part_number, no category_slug

    const owner = <T>(fn: (pg: TestDb['pg']) => Promise<T>) => db.asOwner(fn);
    const run = () =>
      owner(async (pg) => {
        for (const statement of statements) await pg.exec(statement);
      });
    const definition = () =>
      owner(
        async (pg) =>
          (
            await pg.query<{ d: string }>(
              `select pg_get_functiondef('${FN}'::regprocedure) as d`,
            )
          ).rows[0].d,
      );
    const install = (def: string) => owner((pg) => pg.exec(def));
    const attributes = () =>
      owner(
        async (pg) =>
          (
            await pg.query<Record<string, unknown>>(
              `select p.prosecdef as secdef, p.provolatile as volatile, p.proconfig::text as config,
                      (p.proconfig = array['search_path=""']) as empty_search_path,
                      pg_get_userbyid(p.proowner) as owner, p.proacl::text as acl,
                      has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
                      has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
                      (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a
                                                    where a.grantee = 0 and a.privilege_type = 'EXECUTE')) as everyone
                 from pg_proc p where p.oid = '${FN}'::regprocedure`,
            )
          ).rows[0],
      );
    const product = (store: string, slug: string) =>
      owner(
        async (pg) =>
          (
            await pg.query<{ d: Record<string, any> | null }>(
              'select public.get_public_product($1, $2) as d',
              [store, slug],
            )
          ).rows[0].d,
      );

    /** The old hosted function: 0078's slug select item and key removed, 0073's `part_number` added. */
    const hostedShape = (def: string) =>
      def
        .replace(SELECT_ITEM, '')
        .replace(KEY_LINE, '')
        .replace('p.sku,', 'p.sku, p.part_number,')
        .replace(
          "'sku', v_product.sku,",
          "'sku', v_product.sku, 'part_number', v_product.part_number,",
        );
    /** What the patch must add and nothing more. */
    const strip = (def: string) =>
      def
        .replace(SELECT_ITEM, '')
        .replace(" 'category_slug', v_product.category_slug,", '');

    beforeAll(async () => {
      db = await createTestDb();
      w = await seedWorld(db);
      await owner(async (pg) => {
        await pg.exec(
          'alter table public.products add column part_number text',
        );
        storeB2 = (
          await pg.query<{ id: string }>(
            `insert into stores (tenant_id, name, slug) values ($1, 'Alpha Two', 'alpha-two') returning id`,
            [w.tenantA],
          )
        ).rows[0].id;
        for (const [store, id, name, slug] of [
          [w.storeA, 'a', 'Mugs', 'mugs-a'],
          [storeB2, 'b', 'Cups', 'cups-b'],
        ])
          await pg.query(
            `insert into categories (id, tenant_id, store_id, name, slug)
             values (${id === 'a' ? "'00000000-0000-4000-8000-0000000000a1'" : "'00000000-0000-4000-8000-0000000000b1'"}, $1, $2, $3, $4)`,
            [w.tenantA, store, name, slug],
          );
        for (const [store, name, slug, cat, part] of [
          [
            w.storeA,
            'Mug',
            'mug',
            '00000000-0000-4000-8000-0000000000a1',
            'PN-1',
          ],
          [
            storeB2,
            'Cup',
            'cup',
            '00000000-0000-4000-8000-0000000000b1',
            'PN-2',
          ],
        ]) {
          const id = (
            await pg.query<{ id: string }>(
              `insert into products (tenant_id, store_id, name, slug, price_minor, quantity, status, part_number)
               values ($1, $2, $3, $4, 1000, 5, 'active', $5) returning id`,
              [w.tenantA, store, name, slug, part],
            )
          ).rows[0].id;
          await pg.query(
            `insert into product_categories (tenant_id, store_id, product_id, category_id) values ($1, $2, $3, $4)`,
            [w.tenantA, store, id, cat],
          );
          await pg.query(`update products set category_id = $2 where id = $1`, [
            id,
            cat,
          ]);
        }
      });
      original = await definition();
      old = hostedShape(original);
    });

    afterAll(async () => {
      await db?.close();
    });

    describe('the fixture of the old hosted function', () => {
      it('has part_number, no category_slug and the isolation filters', () => {
        expect(old).not.toBe(original);
        expect(old).toContain('part_number');
        expect(old).not.toContain('category_slug');
        expect(count(old, STORE)).toBeGreaterThanOrEqual(1);
        expect(count(old, STORE)).toBeGreaterThanOrEqual(count(old, TENANT));
      });

      it('answers without the key', async () => {
        await install(old);
        try {
          const data = await product('alpha-shop', 'mug');
          expect(data?.product).not.toHaveProperty('category_slug');
          expect(data?.product).toMatchObject({
            category_name: 'Mugs',
            part_number: 'PN-1',
          });
        } finally {
          await install(original);
        }
      });
    });

    describe('patching the old function', () => {
      it('adds exactly the select item and the key, and nothing else', async () => {
        await install(old);
        try {
          await run();
          const patched = await definition();
          expect(patched).not.toBe(old);
          expect(count(patched, 'AS category_slug')).toBe(1);
          expect(
            count(patched, "'category_slug', v_product.category_slug"),
          ).toBe(1);
          expect(strip(patched)).toBe(old);
          expect(patched).toContain(
            SELECT_ANCHOR.replace('\n  INTO v_product', ','),
          );
          expect(patched).toContain(`${KEY_ANCHOR} 'category_slug'`);
        } finally {
          await install(original);
        }
      });

      it('returns the slug of the primary category, per store, and keeps part_number and every other field', async () => {
        await install(old);
        try {
          const before = await product('alpha-shop', 'mug');
          await run();
          const mug = await product('alpha-shop', 'mug');
          const cup = await product('alpha-two', 'cup');
          expect(mug?.product).toMatchObject({
            category_name: 'Mugs',
            category_slug: 'mugs-a',
            part_number: 'PN-1',
          });
          expect(cup?.product).toMatchObject({
            category_name: 'Cups',
            category_slug: 'cups-b',
            part_number: 'PN-2',
          });
          const { category_slug: _slug, ...rest } = mug!.product;
          expect(rest).toEqual(before!.product);
          expect({ ...mug, product: rest }).toEqual(before);
        } finally {
          await install(original);
        }
      });

      it('has a null category_slug for a product without a category', async () => {
        await install(old);
        try {
          await owner(async (pg) => {
            await pg.query(
              `insert into products (tenant_id, store_id, name, slug, price_minor, quantity, status)
               values ($1, $2, 'Plain', 'plain', 100, 1, 'active')`,
              [w.tenantA, w.storeA],
            );
          });
          await run();
          expect((await product('alpha-shop', 'plain'))?.product).toMatchObject(
            {
              category_name: null,
              category_slug: null,
            },
          );
        } finally {
          await owner((pg) =>
            pg.exec(`delete from products where slug = 'plain'`),
          );
          await install(original);
        }
      });

      it('keeps every tenant/store filter pair and the store isolation', async () => {
        await install(old);
        try {
          const before = await definition();
          await run();
          const after = await definition();
          expect(count(after, TENANT)).toBe(count(before, TENANT));
          expect(count(after, STORE)).toBe(count(before, STORE));
          expect(count(after, 'part_number')).toBe(
            count(before, 'part_number'),
          );
          // a product of the other store of the same organization is not found
          expect(await product('alpha-shop', 'cup')).toBeNull();
          expect(await product('alpha-two', 'mug')).toBeNull();
        } finally {
          await install(original);
        }
      });

      it('keeps the owner, privileges and security attributes', async () => {
        await install(old);
        try {
          const before = await attributes();
          await run();
          expect(await attributes()).toEqual(before);
          expect(await attributes()).toMatchObject({
            secdef: true,
            volatile: 's',
            empty_search_path: true,
            owner: 'postgres',
            authenticated: true,
            anon: false,
            everyone: false,
          });
        } finally {
          await install(original);
        }
      });

      it('is idempotent: a second and third run change nothing', async () => {
        await install(old);
        try {
          await run();
          const once = await definition();
          const attrs = await attributes();
          await run();
          await run();
          expect(await definition()).toBe(once);
          expect(await attributes()).toEqual(attrs);
        } finally {
          await install(original);
        }
      });
    });

    describe('a function that already has category_slug', () => {
      it('is left exactly as it is (the journal-built function, 0078 style)', async () => {
        expect(original).toContain("'category_slug', v_product.category_slug");
        const attrs = await attributes();
        await run();
        expect(await definition()).toBe(original);
        expect(await attributes()).toEqual(attrs);
        await run();
        expect(await definition()).toBe(original);
      });
    });

    describe('refusing to patch a function it cannot patch safely', () => {
      const refuses = async (def: string, message: RegExp) => {
        await install(def);
        try {
          await expect(run()).rejects.toThrow(message);
          expect(await definition()).toBe(def); // nothing was replaced
        } finally {
          await install(original);
        }
      };

      it('refuses when the function does not exist', async () => {
        await owner((pg) => pg.exec(`drop function ${FN}`));
        try {
          await expect(run()).rejects.toThrow(
            /get_public_product\(text, text\) does not exist/,
          );
        } finally {
          await install(original);
        }
        expect(await definition()).toBe(original);
      });

      it('refuses a function that holds only the select item', async () => {
        await refuses(
          old.replace(
            SELECT_ANCHOR,
            SELECT_ANCHOR.replace(
              '\n  INTO v_product',
              ',\n         NULL::text AS category_slug\n  INTO v_product',
            ),
          ),
          /only part of the category_slug change/,
        );
      });

      it('refuses a function that holds only the key', async () => {
        await refuses(
          old.replace(KEY_ANCHOR, `${KEY_ANCHOR} 'category_slug', NULL,`),
          /only part of the category_slug change/,
        );
        await refuses(
          original.replace(SELECT_ITEM, ''),
          /only part of the category_slug change/,
        );
        await refuses(
          original.replace(KEY_LINE, ''),
          /only part of the category_slug change/,
        );
      });

      it('refuses when the select anchor is missing', async () => {
        await refuses(
          old.replace('AS category_name', 'AS category_label'),
          /category_name select item was found 0 times/,
        );
      });

      it('refuses when the select anchor occurs twice', async () => {
        const ambiguous = old.replace(
          /\bBEGIN\b/,
          `BEGIN\n  /* ${SELECT_ANCHOR} */`,
        );
        expect(ambiguous).not.toBe(old);
        await refuses(ambiguous, /category_name select item was found 2 times/);
      });

      it('refuses when the key anchor is missing', async () => {
        await refuses(
          old.replace(KEY_ANCHOR, "'category', v_product.category_name,"),
          /category_name JSON key was found 0 times/,
        );
      });

      it('refuses when the key anchor occurs twice', async () => {
        const ambiguous = old.replace(
          /\bBEGIN\b/,
          `BEGIN\n  /* ${KEY_ANCHOR} */`,
        );
        expect(ambiguous).not.toBe(old);
        await refuses(ambiguous, /category_name JSON key was found 2 times/);
      });

      it('refuses a function that lost its store filters', async () => {
        const stripped = old.split(` AND p.${STORE}`).join('');
        expect(stripped).not.toBe(old);
        await refuses(
          stripped.split(` AND ${STORE}`).join(''),
          /repair the store isolation/,
        );
      });

      it('refuses a function with a tenant filter that has no store partner', async () => {
        const once = old.replace(` AND p.${STORE}`, '');
        expect(once).not.toBe(old);
        // only meaningful while the counts really differ
        if (count(once, STORE) < count(once, TENANT))
          await refuses(once, /repair the store isolation/);
      });
    });

    describe('the journal', () => {
      it('lists 0092 after every earlier entry, with a newer timestamp, and later entries after it', () => {
        const journal = JSON.parse(
          readFileSync(resolve(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8'),
        ) as { entries: { idx: number; when: number; tag: string }[] };
        const i = journal.entries.findIndex(
          (e) => e.tag === '0092_public_product_category_slug',
        );
        expect(i).toBeGreaterThanOrEqual(0);
        expect(journal.entries[i].idx).toBe(i);
        for (const e of journal.entries.slice(0, i))
          expect(journal.entries[i].when).toBeGreaterThan(e.when);
        // Later migrations (0093 and on) must be newer still, or the migrator skips them.
        for (const e of journal.entries.slice(i + 1))
          expect(e.when).toBeGreaterThan(journal.entries[i].when);
      });
    });
  },
);
