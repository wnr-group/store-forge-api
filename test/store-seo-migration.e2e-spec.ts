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
 * Migration 0072 (store SEO metadata) patches get_public_storefront IN PLACE. It runs after the store-isolation migrations (0085), so it must
 * keep their `p.store_id = v_store.id` product filter, the function's owner, privileges and security attributes, and it must refuse to run
 * against a function it cannot patch safely. The in-memory PGlite database (no real database) is migrated with the whole journal, then the
 * migration file itself is run again, the way the Drizzle migrator splits it.
 */
const FILE = resolve(MIGRATIONS_DIR, '0072_store_seo_metadata.sql');
const FN = 'public.get_public_storefront(text)';
const ISO = 'p.store_id = v_store.id';

const statements = readFileSync(FILE, 'utf8')
  .split('--> statement-breakpoint')
  .map((s) => s.trim())
  .filter(Boolean);
/** The function patch is the last statement of the file. */
const patchStatement = statements[statements.length - 1];

describe.skipIf(!migrationsAvailable)(
  'store SEO metadata: migration 0072 (e2e)',
  () => {
    let db: TestDb;
    let w: World;
    let storeB2: string;

    const owner = <T>(fn: (pg: TestDb['pg']) => Promise<T>) => db.asOwner(fn);
    const runFile = () =>
      owner(async (pg) => {
        for (const statement of statements) await pg.exec(statement);
      });
    const runPatch = () => owner((pg) => pg.exec(patchStatement));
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
    const storefront = (slug: string) =>
      owner(
        async (pg) =>
          (
            await pg.query<{ s: Record<string, unknown> | null }>(
              'select public.get_public_storefront($1) as s',
              [slug],
            )
          ).rows[0].s,
      );
    const productNames = async (slug: string) =>
      (((await storefront(slug))?.products ?? []) as { name: string }[]).map(
        (p) => p.name,
      );

    /** The function as it was before the SEO patch: the two columns and the two keys removed, nothing else touched. */
    const withoutSeo = (def: string) =>
      def
        .replace(', s.meta_title, s.meta_description', '')
        .replace(/\n\s+'meta_title', v_store\.meta_title,/, '')
        .replace(/\n\s+'meta_description', v_store\.meta_description,/, '');

    beforeAll(async () => {
      db = await createTestDb();
      w = await seedWorld(db);
      await owner(async (pg) => {
        storeB2 = (
          await pg.query<{ id: string }>(
            `insert into stores (tenant_id, name, slug) values ($1, 'Alpha Two', 'alpha-two') returning id`,
            [w.tenantA],
          )
        ).rows[0].id;
        await pg.query(
          `insert into products (tenant_id, store_id, name, slug, price_minor, quantity, status) values
           ($1, $2, 'Mug', 'mug', 25000, 5, 'active'), ($1, $3, 'Cup', 'cup', 12000, 7, 'active')`,
          [w.tenantA, w.storeA, storeB2],
        );
      });
    });

    afterAll(async () => {
      await db?.close();
    });

    describe('the migrated function', () => {
      it('keeps the store product isolation and adds both SEO keys', async () => {
        const def = await definition();
        expect(def).toContain(ISO);
        expect(def).toContain('s.meta_title, s.meta_description');
        expect(def).toContain("'meta_title', v_store.meta_title");
        expect(def).toContain("'meta_description', v_store.meta_description");
      });

      it('shows each of two stores of one organization only its own products', async () => {
        expect(await productNames('alpha-shop')).toEqual(['Mug']);
        expect(await productNames('alpha-two')).toEqual(['Cup']);
      });

      it('returns null SEO metadata by default', async () => {
        for (const slug of ['alpha-shop', 'alpha-two'])
          expect(await storefront(slug)).toMatchObject({
            meta_title: null,
            meta_description: null,
          });
      });

      it("returns each store's own SEO metadata", async () => {
        await owner(async (pg) => {
          await pg.query(
            `update stores set meta_title = 'Alpha: mugs', meta_description = 'Mugs for every desk.' where id = $1`,
            [w.storeA],
          );
          await pg.query(
            `update stores set meta_title = 'Alpha Two: cups' where id = $1`,
            [storeB2],
          );
        });
        expect(await storefront('alpha-shop')).toMatchObject({
          meta_title: 'Alpha: mugs',
          meta_description: 'Mugs for every desk.',
        });
        expect(await storefront('alpha-two')).toMatchObject({
          meta_title: 'Alpha Two: cups',
          meta_description: null,
        });
        // the SEO keys never cost a store its own products
        expect(await productNames('alpha-shop')).toEqual(['Mug']);
        expect(await productNames('alpha-two')).toEqual(['Cup']);
      });
    });

    describe('security attributes and privileges', () => {
      it('are the ones of the isolated function: definer, stable, empty search_path, owner postgres, authenticated only', async () => {
        expect(await attributes()).toMatchObject({
          secdef: true,
          volatile: 's',
          empty_search_path: true,
          owner: 'postgres',
          authenticated: true,
          anon: false,
          everyone: false,
        });
      });
    });

    describe('running the migration again', () => {
      it('does not fail and leaves the function, its owner and its privileges as they were', async () => {
        const before = { def: await definition(), attrs: await attributes() };
        await runFile();
        expect(await definition()).toBe(before.def);
        expect(await attributes()).toEqual(before.attrs);
        await runFile();
        expect(await definition()).toBe(before.def);
        expect(await attributes()).toEqual(before.attrs);
      });

      it('leaves exactly one of each constraint', async () => {
        const rows = await owner(
          async (pg) =>
            (
              await pg.query<{ conname: string; n: number }>(
                `select conname, count(*)::int as n from pg_constraint
                  where conrelid = 'public.stores'::regclass and conname in ('stores_meta_title_check', 'stores_meta_description_check')
                  group by conname order by conname`,
              )
            ).rows,
        );
        expect(rows).toEqual([
          { conname: 'stores_meta_description_check', n: 1 },
          { conname: 'stores_meta_title_check', n: 1 },
        ]);
      });
    });

    describe('patching the function of a database that has not got the SEO metadata yet', () => {
      it('adds exactly the two columns and the two keys, and nothing else', async () => {
        const original = await definition();
        const old = withoutSeo(original);
        expect(old).not.toContain('meta_title');
        await install(old);
        try {
          expect((await storefront('alpha-shop')) ?? {}).not.toHaveProperty(
            'meta_title',
          );
          await runPatch();
          expect(await definition()).toBe(original);
          expect(await storefront('alpha-shop')).toMatchObject({
            meta_title: 'Alpha: mugs',
          });
          expect(await productNames('alpha-shop')).toEqual(['Mug']);
        } finally {
          await install(original);
        }
      });
    });

    describe('refusing to patch a function it cannot patch safely', () => {
      const refuses = async (
        def: string,
        message: RegExp,
        original: string,
      ) => {
        await install(def);
        try {
          await expect(runPatch()).rejects.toThrow(message);
          expect(await definition()).toBe(def); // nothing was replaced
        } finally {
          await install(original);
        }
      };

      it('refuses a function without the store product filter', async () => {
        const original = await definition();
        await refuses(
          withoutSeo(original).replace(` AND ${ISO}`, ''),
          /no "p\.store_id = v_store\.id" product filter/,
          original,
        );
      });

      it('refuses a function that lost the store product filter even when it already has the SEO metadata', async () => {
        const original = await definition();
        await refuses(
          original.replace(` AND ${ISO}`, ''),
          /no "p\.store_id = v_store\.id" product filter/,
          original,
        );
      });

      it('refuses a function that holds only part of the SEO change', async () => {
        const original = await definition();
        await refuses(
          original.replace(
            /\n\s+'meta_description', v_store\.meta_description,/,
            '',
          ),
          /only part of the SEO metadata change/,
          original,
        );
        await refuses(
          original.replace(
            ', s.meta_title, s.meta_description',
            ', s.meta_title',
          ),
          /only part of the SEO metadata change/,
          original,
        );
      });

      it('refuses an anchor that occurs more than once', async () => {
        const original = await definition();
        const old = withoutSeo(original);
        const ambiguous = old.replace(
          /\bBEGIN\b/,
          `BEGIN\n  -- SELECT s.id, s.tenant_id, s.name, s.slug, s.description, s.logo_url, s.currency INTO v_store`,
        );
        expect(ambiguous).not.toBe(old);
        await refuses(ambiguous, /store SELECT was found 2 times/, original);
      });

      it('refuses an anchor that is missing', async () => {
        const original = await definition();
        await refuses(
          withoutSeo(original).replace(
            "'currency', v_store.currency,",
            "'money', v_store.currency,",
          ),
          /currency key was found 0 times/,
          original,
        );
      });

      it('refuses when the function does not exist', async () => {
        const original = await definition();
        await owner((pg) => pg.exec(`drop function ${FN}`));
        try {
          await expect(runPatch()).rejects.toThrow(
            /get_public_storefront\(text\) does not exist/,
          );
        } finally {
          await install(original);
        }
        expect(await definition()).toBe(original);
      });
    });

    describe('the length constraints', () => {
      const setTitle = (n: number) =>
        owner((pg) =>
          pg.query(`update stores set meta_title = $2 where id = $1`, [
            w.storeA,
            'x'.repeat(n),
          ]),
        );
      const setDescription = (n: number) =>
        owner((pg) =>
          pg.query(`update stores set meta_description = $2 where id = $1`, [
            w.storeA,
            'y'.repeat(n),
          ]),
        );

      it('accept the longest title and description', async () => {
        await setTitle(70);
        await setDescription(160);
      });

      it('reject a longer title or description', async () => {
        await expect(setTitle(71)).rejects.toThrow(/stores_meta_title_check/);
        await expect(setDescription(161)).rejects.toThrow(
          /stores_meta_description_check/,
        );
      });

      it('stop a constraint of the same name with a different rule', async () => {
        await owner(async (pg) => {
          await pg.exec(
            `alter table public.stores drop constraint stores_meta_title_check;
             alter table public.stores add constraint stores_meta_title_check check (char_length(meta_title) <= 100)`,
          );
        });
        try {
          await expect(runFile()).rejects.toThrow(
            /stores_meta_title_check already exists with a different rule/,
          );
        } finally {
          await owner(async (pg) => {
            await pg.exec(
              `alter table public.stores drop constraint stores_meta_title_check;
               alter table public.stores add constraint stores_meta_title_check
                 check (meta_title is null or char_length(meta_title) <= 70)`,
            );
          });
        }
        await runFile(); // and the migration is happy again
      });
    });
  },
);
