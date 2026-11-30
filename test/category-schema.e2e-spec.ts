import { sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rowsOf } from '../src/database/database.service.js';
import {
  asUser,
  createTestDb,
  createUser,
  MIGRATIONS_DIR,
  migrationsAvailable,
  provision,
  type TestDb,
} from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

/** Migration 0075: category columns, the product_categories mapping, its constraints, RLS and the backfill. */
describe.skipIf(!migrationsAvailable)(
  'category schema (migration 0075)',
  () => {
    let db: TestDb;
    let w: World;

    beforeAll(async () => {
      db = await createTestDb();
      w = await seedWorld(db);
    });
    afterAll(async () => {
      await db?.close();
    });

    const slug = (p: string) =>
      `${p}-${Math.random().toString(36).slice(2, 8)}`;

    /** The SQLSTATE of a failed owner query ('' when it did not fail). */
    const failure = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        return '';
      } catch (e) {
        const err = e as { code?: string; cause?: { code?: string } };
        return err.code ?? err.cause?.code ?? 'unknown';
      }
    };

    const category = (
      tenant: string,
      name: string,
      parentId: string | null = null,
    ) =>
      db.asOwner(async (pg) => {
        const r = await pg.query<{ id: string }>(
          'insert into categories (tenant_id, name, slug, parent_id) values ($1,$2,$3,$4) returning id',
          [tenant, name, slug('c'), parentId],
        );
        return r.rows[0].id;
      });
    /** A product; its primary category (if any) is assigned in the same transaction, as migration 0076 requires. */
    const product = (tenant: string, categoryId: string | null = null) =>
      db.asOwner((pg) =>
        pg.transaction(async (tx) => {
          const r = await tx.query<{ id: string }>(
            'insert into products (tenant_id, name, slug, category_id) values ($1,$2,$3,$4) returning id',
            [tenant, 'Item', slug('p'), categoryId],
          );
          if (categoryId)
            await tx.query(
              'insert into product_categories (tenant_id, product_id, category_id) values ($1,$2,$3)',
              [tenant, r.rows[0].id, categoryId],
            );
          return r.rows[0].id;
        }),
      );
    const link = (tenant: string, productId: string, categoryId: string) =>
      db.asOwner((pg) =>
        pg.query(
          'insert into product_categories (tenant_id, product_id, category_id) values ($1,$2,$3)',
          [tenant, productId, categoryId],
        ),
      );
    const count = (table: string, where = 'true', params: unknown[] = []) =>
      db.asOwner(async (pg) => {
        const r = await pg.query<{ n: number }>(
          `select count(*)::int as n from ${table} where ${where}`,
          params,
        );
        return r.rows[0].n;
      });

    describe('categories columns', () => {
      it('gives a new category the defaults: active, order 0, no image', async () => {
        const id = await category(w.tenantA, 'Defaults');
        const row = await db.asOwner(
          async (pg) =>
            (
              await pg.query<{
                is_active: boolean;
                display_order: number;
                image_path: string | null;
              }>(
                'select is_active, display_order, image_path from categories where id = $1',
                [id],
              )
            ).rows[0],
        );
        expect(row).toEqual({
          is_active: true,
          display_order: 0,
          image_path: null,
        });
      });

      it('rejects a negative display order (23514)', async () => {
        const code = await failure(() =>
          db.asOwner((pg) =>
            pg.query(
              'insert into categories (tenant_id, name, slug, display_order) values ($1,$2,$3,-1)',
              [w.tenantA, 'Neg', slug('neg')],
            ),
          ),
        );
        expect(code).toBe('23514');
      });

      it('accepts an image path inside its own category folder and rejects any other path (23514)', async () => {
        const id = await category(w.tenantA, 'With image');
        const set = (path: string) =>
          db.asOwner((pg) =>
            pg.query('update categories set image_path = $2 where id = $1', [
              id,
              path,
            ]),
          );
        expect(
          await failure(() => set(`${w.tenantA}/categories/${id}/a.png`)),
        ).toBe('');
        // Another organization's folder, another category's folder, a collection folder and path traversal.
        for (const bad of [
          `${w.tenantB}/categories/${id}/a.png`,
          `${w.tenantA}/categories/${crypto.randomUUID()}/a.png`,
          `${w.tenantA}/collections/${id}/a.png`,
          `${w.tenantA}/${id}/a.png`,
        ])
          expect(await failure(() => set(bad)), bad).toBe('23514');
      });
    });

    describe('product_categories constraints', () => {
      it('lets one product have many categories and one category many products', async () => {
        const [c1, c2] = [
          await category(w.tenantA, 'M1'),
          await category(w.tenantA, 'M2'),
        ];
        const [p1, p2] = [await product(w.tenantA), await product(w.tenantA)];
        await link(w.tenantA, p1, c1);
        await link(w.tenantA, p1, c2);
        await link(w.tenantA, p2, c1);
        expect(await count('product_categories', 'product_id = $1', [p1])).toBe(
          2,
        );
        expect(
          await count('product_categories', 'category_id = $1', [c1]),
        ).toBe(2);
      });

      it('rejects a duplicate assignment (23505)', async () => {
        const c = await category(w.tenantA, 'Dup');
        const p = await product(w.tenantA);
        await link(w.tenantA, p, c);
        expect(await failure(() => link(w.tenantA, p, c))).toBe('23505');
      });

      it('rejects an assignment across organizations in either direction (23503)', async () => {
        const cA = await category(w.tenantA, 'Own');
        const cB = await category(w.tenantB, 'Foreign');
        const pA = await product(w.tenantA);
        expect(await failure(() => link(w.tenantA, pA, cB))).toBe('23503');
        expect(await failure(() => link(w.tenantB, pA, cB))).toBe('23503');
        expect(await failure(() => link(w.tenantB, pA, cA))).toBe('23503');
      });

      it('removes the assignments of a deleted product and keeps the categories', async () => {
        const c = await category(w.tenantA, 'Keep');
        const p = await product(w.tenantA);
        await link(w.tenantA, p, c);
        await db.asOwner((pg) =>
          pg.query('delete from products where id = $1', [p]),
        );
        expect(await count('product_categories', 'product_id = $1', [p])).toBe(
          0,
        );
        expect(await count('categories', 'id = $1', [c])).toBe(1);
      });

      it('refuses to delete a category that still has assigned products (23503)', async () => {
        const c = await category(w.tenantA, 'Busy');
        await link(w.tenantA, await product(w.tenantA), c);
        const code = await failure(() =>
          db.asOwner((pg) =>
            pg.query('delete from categories where id = $1', [c]),
          ),
        );
        expect(code).toBe('23503');
        expect(await count('categories', 'id = $1', [c])).toBe(1);
      });
    });

    describe('deleting an organization', () => {
      it('removes nested categories, products and assignments together', async () => {
        const owner = await createUser(db, 'gamma-owner@example.test');
        const g = await provision(db, w.superAdmin, owner, 'gamma-shop');
        const root = await category(g.tenant_id, 'Electronics');
        const mobiles = await category(g.tenant_id, 'Mobiles', root);
        const android = await category(g.tenant_id, 'Android', mobiles);
        const p = await product(g.tenant_id, android); // primary Android, assigned
        await link(g.tenant_id, p, root);

        await db.asOwner((pg) =>
          pg.query('delete from tenants where id = $1', [g.tenant_id]),
        );

        expect(await count('categories', 'tenant_id = $1', [g.tenant_id])).toBe(
          0,
        );
        expect(await count('products', 'tenant_id = $1', [g.tenant_id])).toBe(
          0,
        );
        expect(
          await count('product_categories', 'tenant_id = $1', [g.tenant_id]),
        ).toBe(0);
      });
    });

    describe('backfill', () => {
      it('copies every primary category into the mapping, once, and leaves products untouched', async () => {
        const c = await category(w.tenantA, 'Primary');
        const file = readFileSync(
          resolve(MIGRATIONS_DIR, '0075_category_hierarchy_and_mapping.sql'),
          'utf8',
        );
        const insert = file.slice(
          file.indexOf('INSERT INTO public.product_categories'),
        );
        // A product from before the assignments existed has a category_id and no assignment. The invariant (0076) only
        // allows that inside a transaction that fixes it before COMMIT, which is what the backfill does.
        const ids = await db.asOwner(async (pg) => {
          await pg.exec('begin');
          const make = async (categoryId: string | null) =>
            (
              await pg.query<{ id: string }>(
                'insert into products (tenant_id, name, slug, category_id) values ($1,$2,$3,$4) returning id',
                [w.tenantA, 'Old', slug('old'), categoryId],
              )
            ).rows[0].id;
          const withCat = await make(c);
          const without = await make(null);
          const before = await pg.query(
            'select 1 from product_categories where product_id = $1',
            [withCat],
          );
          expect(before.rows).toHaveLength(0);
          // The real statement from the migration file, twice: it must be idempotent.
          await pg.exec(insert);
          await pg.exec(insert);
          await pg.exec('commit');
          return { withCat, without };
        });

        expect(
          await count('product_categories', 'product_id = $1', [ids.withCat]),
        ).toBe(1);
        expect(
          await count('product_categories', 'product_id = $1', [ids.without]),
        ).toBe(0);
        expect(
          await count('products', 'id = $1 and category_id = $2', [
            ids.withCat,
            c,
          ]),
        ).toBe(1);
      });
    });

    describe('primary category invariant (migration 0076)', () => {
      const setPrimary = (productId: string, categoryId: string | null) =>
        db.asOwner((pg) =>
          pg.query('update products set category_id = $2 where id = $1', [
            productId,
            categoryId,
          ]),
        );
      const primaryOf = async (productId: string) =>
        (
          await db.asOwner((pg) =>
            pg.query<{ category_id: string | null }>(
              'select category_id from products where id = $1',
              [productId],
            ),
          )
        ).rows[0].category_id;

      it('rejects a primary category that is not assigned, on insert and on update (23503), and changes nothing', async () => {
        const c = await category(w.tenantA, 'Inv A');
        const p = await product(w.tenantA);
        expect(await failure(() => setPrimary(p, c))).toBe('23503');
        expect(await primaryOf(p)).toBeNull();
        const code = await failure(() =>
          db.asOwner((pg) =>
            pg.query(
              'insert into products (tenant_id, name, slug, category_id) values ($1,$2,$3,$4)',
              [w.tenantA, 'Loose', slug('loose'), c],
            ),
          ),
        );
        expect(code).toBe('23503');
      });

      it('accepts the assignment and the primary in one transaction, in either order', async () => {
        const c1 = await category(w.tenantA, 'Inv B1');
        const c2 = await category(w.tenantA, 'Inv B2');
        const p1 = await product(w.tenantA);
        const p2 = await product(w.tenantA);
        await db.asOwner((pg) =>
          pg.transaction(async (tx) => {
            await tx.query(
              'insert into product_categories (tenant_id, product_id, category_id) values ($1,$2,$3)',
              [w.tenantA, p1, c1],
            );
            await tx.query(
              'update products set category_id = $2 where id = $1',
              [p1, c1],
            );
          }),
        );
        await db.asOwner((pg) =>
          pg.transaction(async (tx) => {
            await tx.query(
              'update products set category_id = $2 where id = $1',
              [p2, c2],
            );
            await tx.query(
              'insert into product_categories (tenant_id, product_id, category_id) values ($1,$2,$3)',
              [w.tenantA, p2, c2],
            );
          }),
        );
        expect(await primaryOf(p1)).toBe(c1);
        expect(await primaryOf(p2)).toBe(c2);
      });

      it('refuses to remove the assignment of the primary category unless another primary is chosen in the same transaction', async () => {
        const c1 = await category(w.tenantA, 'Inv C1');
        const c2 = await category(w.tenantA, 'Inv C2');
        const p = await product(w.tenantA, c1);
        await link(w.tenantA, p, c2);
        const drop = (categoryId: string) =>
          db.asOwner((pg) =>
            pg.query(
              'delete from product_categories where product_id = $1 and category_id = $2',
              [p, categoryId],
            ),
          );
        expect(await failure(() => drop(c1))).toBe('23503');
        expect(await count('product_categories', 'product_id = $1', [p])).toBe(
          2,
        );
        // A non-primary assignment can go at any time.
        expect(await failure(() => drop(c2))).toBe('');
        await link(w.tenantA, p, c2);
        // Choosing another primary in the same transaction is fine...
        await db.asOwner((pg) =>
          pg.transaction(async (tx) => {
            await tx.query(
              'delete from product_categories where product_id = $1 and category_id = $2',
              [p, c1],
            );
            await tx.query(
              'update products set category_id = $2 where id = $1',
              [p, c2],
            );
          }),
        );
        expect(await primaryOf(p)).toBe(c2);
        // ...and so is clearing it.
        await db.asOwner((pg) =>
          pg.transaction(async (tx) => {
            await tx.query(
              'delete from product_categories where product_id = $1',
              [p],
            );
            await tx.query(
              'update products set category_id = null where id = $1',
              [p],
            );
          }),
        );
        expect(await primaryOf(p)).toBeNull();
      });

      it('allows a product with assignments and no primary category', async () => {
        const c = await category(w.tenantA, 'Inv D');
        const p = await product(w.tenantA);
        await link(w.tenantA, p, c);
        expect(await primaryOf(p)).toBeNull();
      });

      it('rejects a primary category of another organization (23503)', async () => {
        const foreign = await category(w.tenantB, 'Inv Foreign');
        const p = await product(w.tenantA);
        expect(await failure(() => setPrimary(p, foreign))).toBe('23503');
      });

      it('still deletes a product that has a primary category', async () => {
        const c = await category(w.tenantA, 'Inv E');
        const p = await product(w.tenantA, c);
        await db.asOwner((pg) =>
          pg.query('delete from products where id = $1', [p]),
        );
        expect(await count('product_categories', 'product_id = $1', [p])).toBe(
          0,
        );
      });
    });

    describe('row level security', () => {
      let cat: string;
      let prod: string;
      beforeAll(async () => {
        cat = await category(w.tenantA, 'Secured');
        prod = await product(w.tenantA);
      });

      const insertAs = (userId: string, tenant: string, p: string, c: string) =>
        asUser(db, userId, (tx) =>
          tx.execute(
            sql`insert into product_categories (tenant_id, product_id, category_id) values (${tenant}, ${p}, ${c})`,
          ),
        );
      const visibleTo = (userId: string) =>
        asUser(db, userId, async (tx) =>
          rowsOf<{ n: number }>(
            await tx.execute(
              sql`select count(*)::int as n from product_categories where product_id = ${prod}`,
            ),
          ),
        ).then((rows) => rows[0].n);

      it('lets the owner and a member with Products write add and remove assignments', async () => {
        await insertAs(w.alice, w.tenantA, prod, cat);
        expect(await visibleTo(w.alice)).toBe(1);
        await asUser(db, w.alice, (tx) =>
          tx.execute(
            sql`delete from product_categories where product_id = ${prod}`,
          ),
        );
        expect(await visibleTo(w.alice)).toBe(0);

        await insertAs(w.members.writer, w.tenantA, prod, cat);
        expect(await visibleTo(w.members.writer)).toBe(1);
      });

      it('lets a Products read-only member see assignments but not change them', async () => {
        expect(await visibleTo(w.members.reader)).toBe(1);
        await expect(
          insertAs(w.members.reader, w.tenantA, await product(w.tenantA), cat),
        ).rejects.toThrow();
        await asUser(db, w.members.reader, (tx) =>
          tx.execute(
            sql`delete from product_categories where product_id = ${prod}`,
          ),
        );
        expect(
          await count('product_categories', 'product_id = $1', [prod]),
        ).toBe(1);
      });

      it('hides assignments from a member without Products access and from another organization', async () => {
        expect(await visibleTo(w.members.nothing)).toBe(0);
        expect(await visibleTo(w.bob)).toBe(0);
        expect(await visibleTo(w.carol)).toBe(0);
      });

      it('stops another organization writing into this one', async () => {
        await expect(
          insertAs(w.bob, w.tenantA, await product(w.tenantA), cat),
        ).rejects.toThrow();
        await expect(
          insertAs(w.bob, w.tenantB, await product(w.tenantA), cat),
        ).rejects.toThrow();
      });

      it('lets staff update the new category columns', async () => {
        const id = await category(w.tenantA, 'Editable');
        await asUser(db, w.alice, (tx) =>
          tx.execute(
            sql`update categories set is_active = false, display_order = 7 where id = ${id}`,
          ),
        );
        const row = await db.asOwner(
          async (pg) =>
            (
              await pg.query<{ is_active: boolean; display_order: number }>(
                'select is_active, display_order from categories where id = $1',
                [id],
              )
            ).rows[0],
        );
        expect(row).toEqual({ is_active: false, display_order: 7 });
      });
    });
  },
);
