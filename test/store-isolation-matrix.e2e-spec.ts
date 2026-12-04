import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IS_PUBLIC,
  ORG_SCOPED,
  PLATFORM_ACCESS,
  REQUIRED_PERMISSION,
  TENANT_WIDE,
} from '../src/common/decorators/decorators.js';
import { as, createTestApp, signToken, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

/**
 * Store isolation, the whole surface. Every route the application serves is read from its router (a route added later is covered
 * without touching this file), and every route that belongs to ONE store is exercised as:
 *   - a request that names no store;
 *   - a person of the same organization working in the OTHER store (and a member who was not given it);
 *   - the owner of ANOTHER organization naming this store;
 * with the ids of the other store's real records in every path parameter. Nothing may be answered with the other store's data, and
 * nothing in the database may change.
 */

type Method = 'get' | 'post' | 'put' | 'delete' | 'patch';
interface Route {
  method: Method;
  /** With `:param` placeholders. */
  template: string;
  params: string[];
  tenantWide: boolean;
}
const METHOD_NAMES: Partial<Record<number, Method>> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.DELETE]: 'delete',
  [RequestMethod.PATCH]: 'patch',
};
const first = (v: unknown) =>
  (Array.isArray(v) ? v[0] : v) === undefined
    ? ''
    : String(Array.isArray(v) ? v[0] : v);

/** Every route that belongs to one organization's store, read from the router. */
function storeRoutes(t: TestApp): Route[] {
  const out: Route[] = [];
  const seen = new Set<unknown>();
  for (const mod of t.app.get(ModulesContainer).values()) {
    for (const wrapper of mod.controllers.values()) {
      const ctrl = wrapper.metatype as (new (...a: never[]) => unknown) | null;
      if (!ctrl || seen.has(ctrl)) continue;
      seen.add(ctrl);
      const base = first(Reflect.getMetadata(PATH_METADATA, ctrl));
      const proto = ctrl.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const m = Reflect.getMetadata(METHOD_METADATA, handler) as
          number | undefined;
        const method = m === undefined ? undefined : METHOD_NAMES[m];
        if (!method) continue;
        const meta = <T>(key: string): T | undefined =>
          (Reflect.getMetadata(key, handler) ??
            Reflect.getMetadata(key, ctrl)) as T | undefined;
        const scoped = !!(
          meta<boolean>(ORG_SCOPED) || meta<string>(REQUIRED_PERMISSION)
        );
        if (
          !scoped ||
          meta(PLATFORM_ACCESS) ||
          meta<boolean>(IS_PUBLIC) === true
        )
          continue;
        const sub = first(Reflect.getMetadata(PATH_METADATA, handler));
        const template = `/api/v1/${[base, sub]
          .map((p) => p.replace(/^\/|\/$/g, ''))
          .filter(Boolean)
          .join('/')}`;
        out.push({
          method,
          template,
          params: [...template.matchAll(/:([A-Za-z]+)/g)].map((x) => x[1]),
          tenantWide: meta<boolean>(TENANT_WIDE) === true,
        });
      }
    }
  }
  return out;
}

const fill = (template: string, id: string) =>
  template.replace(/:[A-Za-z]+/g, id);

describe.skipIf(!migrationsAvailable)(
  'store isolation matrix: every route (e2e)',
  () => {
    let t: TestApp;
    let w: World;
    let routes: Route[];
    let s1: string;
    let s2: string;
    let tokens: { alice: string; bob: string; writer: string };
    /** Real records of each store, and a marker that appears in their content only. */
    const ids = { s1: [] as string[], s2: [] as string[], b: [] as string[] };
    const MARK = { s1: 'MARKSTOREONE', s2: 'MARKSTORETWO', b: 'MARKORGBEE' };
    let sweep = 0;

    const call = async (
      r: { method: Method; path: string },
      actor: { token: string; org: string; store?: string },
    ) => {
      let req = request(t.app.getHttpServer())
        [r.method](r.path)
        .set('Authorization', `Bearer ${actor.token}`)
        .set('X-Organization-Id', actor.org)
        .set(
          'X-Forwarded-For',
          `10.${(sweep >> 16) & 255}.${(sweep >> 8) & 255}.${sweep++ & 255}`,
        );
      if (actor.store) req = req.set('X-Store-Id', actor.store);
      return r.method === 'get' || r.method === 'delete' ? req : req.send({});
    };

    /** One fingerprint per table that has a store: its ids and content. Changes if any row of any store is added, changed or removed. */
    const snapshot = async () => {
      const out: Record<string, string> = {};
      await t.db.asOwner(async (pg) => {
        const tables = await pg.query<{ table_name: string }>(
          `select c.table_name from information_schema.columns c
         where c.table_schema = 'public' and c.column_name = 'store_id'
           and exists (select 1 from information_schema.columns i where i.table_schema = 'public' and i.table_name = c.table_name and i.column_name = 'id')
         order by 1`,
        );
        for (const { table_name } of tables.rows) {
          const r = await pg.query<{ h: string }>(
            `select coalesce(md5(string_agg(to_jsonb(x)::text, ',' order by x.id)), '') as h from public."${table_name}" x`,
          );
          out[table_name] = r.rows[0].h;
        }
      });
      return out;
    };

    beforeAll(async () => {
      const db = await createTestDb();
      w = await seedWorld(db);
      t = await createTestApp(db);
      const alice = await as(t, w.alice);
      s1 = w.storeA;
      s2 = (
        await alice
          .post('/stores', { name: 'Alpha Two', slug: 'alpha-two' })
          .expect(201)
      ).body.data.id;
      tokens = {
        alice: await signToken(w.alice),
        bob: await signToken(w.bob),
        writer: await signToken(w.members.writer),
      };
      // The same kind of records in each of the three stores, each carrying its own marker.
      const stores: [keyof typeof ids, string, string][] = [
        ['s1', w.tenantA, s1],
        ['s2', w.tenantA, s2],
        ['b', w.tenantB, w.storeB],
      ];
      await t.db.asOwner(async (pg) => {
        for (const [key, tenant, store] of stores) {
          const m = MARK[key];
          const q = (text: string, params: unknown[] = []) =>
            pg.query(text, [tenant, store, ...params]);
          await q(
            `insert into products (tenant_id, store_id, name, slug, price_minor, quantity, status) values ($1, $2, '${m} Mug', 'mug-${key}', 100, 5, 'active')`,
          );
          await q(
            `insert into categories (tenant_id, store_id, name, slug) values ($1, $2, '${m} Category', 'cat-${key}')`,
          );
          await q(
            `insert into collections (tenant_id, store_id, name, slug) values ($1, $2, '${m} Collection', 'col-${key}')`,
          );
          await q(
            `insert into customers (tenant_id, store_id, email, full_name) values ($1, $2, '${key}@example.test', '${m} Person')`,
          );
          await q(
            `insert into discount_codes (tenant_id, store_id, code, kind, value) values ($1, $2, '${m}', 'fixed', 100)`,
          );
          await q(
            `insert into promotional_campaigns (tenant_id, store_id, name) values ($1, $2, '${m} Campaign')`,
          );
          await q(
            `insert into shipping_zones (tenant_id, store_id, name) values ($1, $2, '${m} Zone')`,
          );
          await q(
            `insert into store_pages (tenant_id, store_id, title, slug) values ($1, $2, '${m} Page', 'page-${key}')`,
          );
          await q(
            `insert into orders (tenant_id, store_id, order_number, currency, subtotal_minor, total_minor) values ($1, $2, 1, 'INR', 100, 100)`,
          );
        }
        const tables = [
          'products',
          'categories',
          'collections',
          'customers',
          'discount_codes',
          'promotional_campaigns',
          'shipping_zones',
          'store_pages',
          'orders',
        ];
        for (const [key, , store] of stores)
          for (const table of tables)
            ids[key].push(
              ...(
                await pg.query<{ id: string }>(
                  `select id::text from ${table} where store_id = $1`,
                  [store],
                )
              ).rows.map((r) => r.id),
            );
      });
      routes = storeRoutes(t).filter((r) => !r.tenantWide);
    });

    afterAll(async () => {
      await t?.close();
      await t?.db.close();
    });

    const leaks = (body: unknown, foreign: string[]) => {
      // An error answer repeats the address that was asked for (`path`), which carries the id being probed: that is not data.
      const { path: asked, ...answer } = (body ?? {}) as Record<
        string,
        unknown
      >;
      void asked;
      const text = JSON.stringify(answer);
      return foreign.filter((x) => text.includes(x));
    };

    it('covers the whole application: every store-specific route is found in the router', () => {
      expect(routes.length).toBeGreaterThan(150);
      expect(routes.filter((r) => r.params.length).length).toBeGreaterThan(60);
      expect(ids.s1.length).toBeGreaterThanOrEqual(9);
      expect(ids.s2.length).toBeGreaterThanOrEqual(9);
    });

    it('refuses every store-specific route that names no store: 400 STORE_REQUIRED, before anything is touched', async () => {
      const before = await snapshot();
      const bad: string[] = [];
      for (const r of routes) {
        const res = await call(
          { method: r.method, path: fill(r.template, randomUUID()) },
          { token: tokens.alice, org: w.tenantA },
        );
        if (res.status !== 400 || res.body?.error?.code !== 'STORE_REQUIRED')
          bad.push(
            `${r.method} ${r.template} -> ${res.status} ${res.body?.error?.code}`,
          );
      }
      expect(bad).toEqual([]);
      expect(await snapshot()).toEqual(before);
    });

    it('shows each store only its own records on every list route', async () => {
      let sawOwn = 0;
      const listRoutes = routes.filter(
        (r) => r.method === 'get' && r.params.length === 0,
      );
      expect(listRoutes.length).toBeGreaterThan(40);
      const bad: string[] = [];
      for (const [store, own, other, ownMark, otherMarks] of [
        [s1, ids.s1, [...ids.s2, ...ids.b], MARK.s1, [MARK.s2, MARK.b]],
        [s2, ids.s2, [...ids.s1, ...ids.b], MARK.s2, [MARK.s1, MARK.b]],
      ] as const) {
        for (const r of listRoutes) {
          const res = await call(
            { method: 'get', path: r.template },
            { token: tokens.alice, org: w.tenantA, store },
          );
          const found = leaks(res.body, [...other, ...otherMarks]);
          if (found.length)
            bad.push(
              `${r.template} in ${store === s1 ? 'store 1' : 'store 2'} showed ${found.join(', ')}`,
            );
          if (leaks(res.body, [...own, ownMark]).length) sawOwn += 1;
        }
      }
      expect(bad).toEqual([]);
      expect(sawOwn).toBeGreaterThan(10); // the routes really return records, so the check above is not vacuous
    });

    it("shows another organization's owner nothing of this one, whatever store they name", async () => {
      const mine = [...ids.s1, ...ids.s2, MARK.s1, MARK.s2];
      const bad: string[] = [];
      for (const store of [s1, s2]) {
        for (const r of routes.filter(
          (x) => x.method === 'get' && x.params.length === 0,
        )) {
          const res = await call(
            { method: 'get', path: r.template },
            { token: tokens.bob, org: w.tenantB, store },
          );
          const found = leaks(res.body, mine);
          if (found.length)
            bad.push(
              `${r.template} naming ${store} showed ${found.join(', ')}`,
            );
        }
      }
      expect(bad).toEqual([]);
    });

    it('shows a member only the stores they were given', async () => {
      // seedWorld made the member before store 2 existed, so they work in store 1 only.
      const bad: string[] = [];
      for (const r of routes.filter(
        (x) => x.method === 'get' && x.params.length === 0,
      )) {
        const res = await call(
          { method: 'get', path: r.template },
          { token: tokens.writer, org: w.tenantA, store: s2 },
        );
        const found = leaks(res.body, [...ids.s2, MARK.s2]);
        if (found.length) bad.push(`${r.template} showed ${found.join(', ')}`);
      }
      expect(bad).toEqual([]);
    });

    it("never reads, changes or deletes another store's record by id, on any route, for any person", async () => {
      const before = await snapshot();
      const withParams = routes.filter((r) => r.params.length > 0);
      expect(withParams.length).toBeGreaterThan(60);
      const bad: string[] = [];
      const actors: {
        who: string;
        token: string;
        org: string;
        store: string;
        foreign: string[];
        marks: string[];
      }[] = [
        {
          who: 'store 1 -> store 2 ids',
          token: tokens.alice,
          org: w.tenantA,
          store: s1,
          foreign: ids.s2,
          marks: [MARK.s2, MARK.b],
        },
        {
          who: 'store 2 -> store 1 ids',
          token: tokens.alice,
          org: w.tenantA,
          store: s2,
          foreign: ids.s1,
          marks: [MARK.s1, MARK.b],
        },
        {
          who: 'other organization -> store 1 ids',
          token: tokens.bob,
          org: w.tenantB,
          store: s1,
          foreign: ids.s1,
          marks: [MARK.s1, MARK.s2],
        },
        {
          who: 'member without store 2 -> store 2 ids',
          token: tokens.writer,
          org: w.tenantA,
          store: s2,
          foreign: ids.s2,
          marks: [MARK.s2],
        },
      ];
      for (const a of actors) {
        for (const r of withParams) {
          // One real record of the other store in every parameter, and a second pass with a different record.
          for (const id of [a.foreign[0], a.foreign[a.foreign.length - 1]]) {
            const res = await call(
              { method: r.method, path: fill(r.template, id) },
              a,
            );
            const found = leaks(res.body, [...a.foreign, ...a.marks]);
            if (found.length)
              bad.push(
                `${a.who}: ${r.method} ${r.template} answered ${res.status} with ${found.join(', ')}`,
              );
          }
        }
      }
      expect(bad).toEqual([]);
      // ...and not one row of any store, in any table, was added, changed or removed by all of that.
      expect(await snapshot()).toEqual(before);
    });
  },
);
