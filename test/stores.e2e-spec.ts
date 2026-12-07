import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { anonymous, as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';
import { DomainVerificationService } from '../src/modules/stores/domain-verification.service.js';

type Client = Awaited<ReturnType<typeof as>>;

describe.skipIf(!migrationsAvailable)('multi-store management (e2e)', () => {
  let t: TestApp;
  let w: World;
  let sup: Client;
  let alice: Client; // Owner of tenant A
  let bob: Client; // Owner of tenant B
  let writer: Client; // member of A with settings: write (but not the Owner)
  let reader: Client; // member of A with settings: read
  let verifier: DomainVerificationService;

  const setLimit = (tenant: string, hard: number | null) =>
    sup
      .put(`/platform/organizations/${tenant}/entitlements/limits/stores`, {
        hard,
      })
      .expect(200);
  const stores = async (c: Client, query = '') =>
    (await c.get(`/stores${query}`).expect(200)).body;
  const create = (c: Client, name: string, extra: object = {}) =>
    c.post('/stores', { name, ...extra });

  beforeAll(async () => {
    const db = await createTestDb();
    w = await seedWorld(db);
    t = await createTestApp(db);
    sup = await as(t, w.superAdmin);
    alice = await as(t, w.alice);
    bob = await as(t, w.bob);
    writer = await as(t, w.members.writer, w.tenantA);
    reader = await as(t, w.members.reader, w.tenantA);
    verifier = t.app.get(DomainVerificationService);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await t?.close();
    await t?.db.close();
  });

  describe('listing and viewing', () => {
    it('lists the organization stores with domain counts, and nobody elses', async () => {
      const body = await stores(alice);
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({
        id: w.storeA,
        slug: 'alpha-shop',
        currency: 'INR',
        domainCount: 0,
        primaryDomain: null,
        status: 'active',
      });
      expect(body.data[0].subdomain).toMatch(/^alpha-shop-[a-z0-9]{5,8}$/);
      expect(body.meta).toMatchObject({ page: 1, total: 1 });
      expect(JSON.stringify(body)).not.toContain(w.storeB);
    });

    it('lets any member read the list, and requires a sign-in', async () => {
      await reader.get('/stores').expect(200);
      await reader.get(`/stores/${w.storeA}`).expect(200);
      const anon = await import('./support/app.js').then((m) => m.anonymous(t));
      await anon.get('/stores').expect(401);
    });

    it('answers 404 for another organization store and 400 for a malformed id', async () => {
      await alice.get(`/stores/${w.storeB}`).expect(404);
      await alice.get(`/stores/${randomUUID()}`).expect(404);
      await alice.get('/stores/not-a-uuid').expect(400);
    });
  });

  describe('creating stores', () => {
    let second: string;

    it('creates a store for the Owner, with the generated address and the primary currency', async () => {
      const res = await create(alice, 'Gamma Outlet', {
        timezone: 'Europe/Berlin',
      }).expect(201);
      second = res.body.data.id;
      expect(res.body.data).toMatchObject({
        name: 'Gamma Outlet',
        slug: 'gamma-outlet',
        currency: 'INR',
        timezone: 'Europe/Berlin',
        status: 'active',
        domainCount: 0,
      });
      expect(res.body.data.subdomain).toMatch(/^gamma-outlet-[a-z0-9]{5,8}$/);
      // the generated host label shares the organization public id with the first store
      const first = (await alice.get(`/stores/${w.storeA}`).expect(200)).body
        .data;
      expect(res.body.data.subdomain.split('-').pop()).toBe(
        first.subdomain.split('-').pop(),
      );
    });

    it('never creates a tenant, a second owner or another subscription', async () => {
      const rows = () =>
        t.db.asOwner((pg) =>
          pg.query<{ t: number; m: number; s: number }>(
            `select (select count(*)::int from tenants) as t,
                    (select count(*)::int from memberships where tenant_id = $1 and role = 'owner') as m,
                    (select count(*)::int from tenant_subscriptions where tenant_id = $1) as s`,
            [w.tenantA],
          ),
        );
      const before = (await rows()).rows[0];
      await create(alice, 'Same Tenant Store').expect(201);
      expect((await rows()).rows[0]).toEqual(before);
    });

    it('takes the organization from the sign-in: a tenant id in the body is refused', async () => {
      await create(alice, 'Sneaky', { tenantId: w.tenantB }).expect(400);
    });

    it('refuses a taken address (also another organization one), reserved and invalid input', async () => {
      const mine = await create(alice, 'Other', {
        slug: 'gamma-outlet',
      }).expect(409);
      expect(mine.body.error.code).toBe('STORE_SLUG_TAKEN');
      await create(alice, 'Other', { slug: 'beta-shop' }).expect(409);
      await create(alice, 'Other', { slug: 'admin' }).expect(400);
      await create(alice, 'Other', { slug: 'Bad_Slug' }).expect(400);
      await create(alice, 'x').expect(400);
      await create(alice, 'Ok name', { currency: 'ZZZ' }).expect(400);
      await create(alice, 'Ok name', { timezone: 'Mars/Base' }).expect(400);
    });

    it('derives a free address when none is given, even for two stores with one name', async () => {
      const a = await create(alice, 'Twin Store').expect(201);
      const b = await create(alice, 'Twin Store').expect(201);
      expect(a.body.data.slug).toBe('twin-store');
      expect(b.body.data.slug).toMatch(/^twin-store-[a-z0-9]{4}$/);
    });

    it('only the Owner can create, archive or restore', async () => {
      const res = await create(writer, 'By Member').expect(403);
      expect(res.body.error.code).toBe('STORE_OWNER_ONLY');
      await create(reader, 'By Reader').expect(403);
      await writer.delete(`/stores/${second}`).expect(403);
      await writer.post(`/stores/${second}/restore`).expect(403);
    });

    it('checks slug availability', async () => {
      const free = await alice
        .get('/stores/slug-availability?slug=brand-new')
        .expect(200);
      expect(free.body.data).toEqual({ slug: 'brand-new', available: true });
      const taken = await alice
        .get('/stores/slug-availability?slug=beta-shop')
        .expect(200);
      expect(taken.body.data.available).toBe(false);
      await alice.get('/stores/slug-availability?slug=admin').expect(400);
    });

    it('paginates and searches', async () => {
      const all = await stores(
        alice,
        '?limit=2&page=1&sortBy=name&sortOrder=asc',
      );
      expect(all.data).toHaveLength(2);
      expect(all.meta.total).toBeGreaterThanOrEqual(4);
      const page2 = await stores(
        alice,
        '?limit=2&page=2&sortBy=name&sortOrder=asc',
      );
      expect(page2.data[0].id).not.toBe(all.data[0].id);
      const found = await stores(alice, '?search=gamma');
      expect(found.data.map((s: { slug: string }) => s.slug)).toEqual([
        'gamma-outlet',
      ]);
      await alice.get('/stores?limit=500').expect(400);
      await alice.get('/stores?status=weird').expect(400);
    });
  });

  describe('finding a store by its address', () => {
    it('finds my own store, never another organization one, never an unknown one', async () => {
      const mine = await alice.get('/stores/by-slug/alpha-shop').expect(200);
      expect(mine.body.data.id).toBe(w.storeA);
      await alice.get('/stores/by-slug/Alpha-Shop').expect(200);
      await alice.get('/stores/by-slug/beta-shop').expect(404);
      await alice.get('/stores/by-slug/nothing-here').expect(404);
      await bob.get('/stores/by-slug/alpha-shop').expect(404);
    });
  });

  describe('editing', () => {
    it('edits one store without touching the others', async () => {
      const list = await stores(alice, '?search=gamma');
      const id = list.data[0].id;
      const res = await alice
        .patch(`/stores/${id}`, {
          name: 'Gamma Prime',
          description: 'Second shop',
          redirectToPrimaryDomain: true,
        })
        .expect(200);
      expect(res.body.data).toMatchObject({
        name: 'Gamma Prime',
        description: 'Second shop',
        redirectToPrimaryDomain: true,
        slug: 'gamma-outlet',
      });
      const first = await alice.get(`/stores/${w.storeA}`).expect(200);
      expect(first.body.data.name).not.toBe('Gamma Prime');
      await alice.patch(`/stores/${id}`, { slug: 'beta-shop' }).expect(409);
      await alice.patch(`/stores/${id}`, { name: 'x' }).expect(400);
      await alice.patch(`/stores/${id}`, { tenantId: w.tenantB }).expect(400);
    });

    it('requires store:manage', async () => {
      await reader.patch(`/stores/${w.storeA}`, { name: 'Nope' }).expect(403);
      await writer
        .patch(`/stores/${w.storeA}`, { description: 'Allowed' })
        .expect(200);
    });

    it('fixes a currency per store: once THAT store has products, another store is free to use its own', async () => {
      await alice
        .post('/products', { name: 'First store item', price: '10' })
        .expect(201);
      // the first store now has a product: its currency is locked...
      await alice.patch(`/stores/${w.storeA}`, { currency: 'USD' }).expect(400);
      expect(
        (await alice.get(`/stores/${w.storeA}`).expect(200)).body.data
          .currencyLocked,
      ).toBe(true);
      // ...but a new store is its own business and may sell in another currency
      const dollar = await create(alice, 'Dollar Shop', {
        currency: 'USD',
      }).expect(201);
      expect(dollar.body.data).toMatchObject({
        currency: 'USD',
        currencyLocked: false,
      });
      const id = dollar.body.data.id as string;
      await alice.patch(`/stores/${id}`, { currency: 'EUR' }).expect(200);
      // once the new store has its own product, its currency locks too, and the first store is unaffected
      await alice
        .post('/products', { name: 'Dollar item', price: '10' })
        .set('X-Store-Id', id)
        .expect(201);
      await alice.patch(`/stores/${id}`, { currency: 'GBP' }).expect(400);
      expect(
        (await alice.get(`/stores/${w.storeA}`).expect(200)).body.data.currency,
      ).toBe('INR');
    });
  });

  describe('isolation between organizations', () => {
    it('never exposes or changes another organization store, whatever the id', async () => {
      await bob.get(`/stores/${w.storeA}`).expect(404);
      await bob.patch(`/stores/${w.storeA}`, { name: 'Hacked' }).expect(404);
      await bob.delete(`/stores/${w.storeA}`).expect(404);
      await bob.post(`/stores/${w.storeA}/restore`).expect(404);
      await bob.get(`/stores/${w.storeA}/domains`).expect(404);
      await bob
        .post(`/stores/${w.storeA}/domains`, { domain: 'steal.example.com' })
        .expect(404);
      const unchanged = await alice.get(`/stores/${w.storeA}`).expect(200);
      expect(unchanged.body.data.status).toBe('active');
      expect(unchanged.body.data.name).not.toBe('Hacked');
    });

    it('does not let an X-Organization-Id of another organization be used', async () => {
      const trespass = await as(t, w.bob, w.tenantA);
      await trespass.get('/stores').expect(403);
    });
  });

  describe('selecting a store explicitly', () => {
    it('GET /store follows X-Store-Id and never falls back to another store', async () => {
      const g = (await stores(alice, '?search=gamma')).data[0];
      const primary = await alice.get('/store').expect(200);
      expect(primary.body.data.id).toBe(w.storeA);
      const chosen = await alice
        .get('/store')
        .set('X-Store-Id', g.id)
        .expect(200);
      expect(chosen.body.data.id).toBe(g.id);
      await alice.get('/store').set('X-Store-Id', w.storeB).expect(404);
      await alice.get('/store').set('X-Store-Id', randomUUID()).expect(404);
      await alice.get('/store').set('X-Store-Id', 'nope').expect(404);
    });

    it('PATCH /store edits the selected store', async () => {
      const g = (await stores(alice, '?search=gamma')).data[0];
      await alice
        .patch('/store', { description: 'Edited through /store' })
        .set('X-Store-Id', g.id)
        .expect(200);
      const view = await alice.get(`/stores/${g.id}`).expect(200);
      expect(view.body.data.description).toBe('Edited through /store');
      const first = await alice.get(`/stores/${w.storeA}`).expect(200);
      expect(first.body.data.description).not.toBe('Edited through /store');
    });
  });

  describe('plan limit and archiving (organization B)', () => {
    const bobStore = () => bob.get('/stores').expect(200);
    let extra: string;

    it('has no limit on a plan without a stores row', async () => {
      const u = (await bob.get('/stores/usage').expect(200)).body.data;
      expect(u).toMatchObject({
        used: 1,
        archived: 0,
        max: null,
        remaining: null,
        canCreate: true,
        limitReached: false,
      });
      expect(u.planName).toBeTruthy();
    });

    it('refuses a store beyond the hard limit, and says so', async () => {
      await setLimit(w.tenantB, 2);
      const ok = await create(bob, 'Bee Two').expect(201);
      extra = ok.body.data.id;
      const refused = await create(bob, 'Bee Three').expect(403);
      expect(refused.body.error.code).toBe('PLAN_LIMIT_REACHED');
      expect(refused.body.error.details).toMatchObject({
        limit: 'stores',
        used: 2,
        hard: 2,
      });
      const u = (await bob.get('/stores/usage').expect(200)).body.data;
      expect(u).toMatchObject({
        used: 2,
        max: 2,
        remaining: 0,
        canCreate: false,
        limitReached: true,
      });
      expect((await bobStore()).body.meta.total).toBe(2);
    });

    it('lets two simultaneous requests create only what the plan has room for', async () => {
      await setLimit(w.tenantB, 3);
      const results = await Promise.all(
        ['Race One', 'Race Two', 'Race Three', 'Race Four'].map((n) =>
          create(bob, n),
        ),
      );
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      expect(
        results.filter((r) => r.status === 403).map((r) => r.body.error.code),
      ).toEqual([
        'PLAN_LIMIT_REACHED',
        'PLAN_LIMIT_REACHED',
        'PLAN_LIMIT_REACHED',
      ]);
      await setLimit(w.tenantB, 2);
    });

    it('does not count archived stores, and re-checks the limit when one is restored', async () => {
      const created = (await bobStore()).body.data as { id: string }[];
      const newest = created.find((s) => s.id !== extra && s.id !== w.storeB)!;
      // 3 active under a limit of 2 cannot happen through the API; archive the race winner to get back to 2
      const archived = await bob.delete(`/stores/${newest.id}`).expect(200);
      expect(archived.body.data).toMatchObject({
        status: 'archived',
        id: newest.id,
      });
      expect(archived.body.data.archivedAt).toBeTruthy();
      const u = (await bob.get('/stores/usage').expect(200)).body.data;
      expect(u).toMatchObject({ used: 2, archived: 1, canCreate: false });

      // at the limit: restoring would be a 3rd active store
      const refused = await bob
        .post(`/stores/${newest.id}/restore`)
        .expect(403);
      expect(refused.body.error.code).toBe('PLAN_LIMIT_REACHED');

      // archiving another frees a slot: a new store fits, and then the restore no longer does
      await bob.delete(`/stores/${extra}`).expect(200);
      await create(bob, 'Bee Replacement').expect(201);
      await bob.post(`/stores/${newest.id}/restore`).expect(403);
      // free a slot again, restore works and the status comes back
      const list = (await bobStore()).body.data as {
        id: string;
        slug: string;
      }[];
      const replacement = list.find((s) => s.slug === 'bee-replacement')!;
      await bob.delete(`/stores/${replacement.id}`).expect(200);
      const back = await bob.post(`/stores/${newest.id}/restore`).expect(200);
      expect(back.body.data).toMatchObject({
        status: 'active',
        archivedAt: null,
      });
    });

    it('lists archived stores only on request, and refuses edits to them', async () => {
      const active = (await bobStore()).body.data as { status: string }[];
      expect(active.every((s) => s.status !== 'archived')).toBe(true);
      const archivedOnly = await bob.get('/stores?status=archived').expect(200);
      expect(archivedOnly.body.data.length).toBeGreaterThan(0);
      expect(
        archivedOnly.body.data.every(
          (s: { status: string }) => s.status === 'archived',
        ),
      ).toBe(true);
      const all = await bob.get('/stores?status=all').expect(200);
      expect(all.body.meta.total).toBeGreaterThan(active.length);
      const id = archivedOnly.body.data[0].id;
      const res = await bob
        .patch(`/stores/${id}`, { name: 'Edited' })
        .expect(409);
      expect(res.body.error.code).toBe('STORE_ARCHIVED');
      await bob
        .post(`/stores/${id}/domains`, { domain: 'archived.example.com' })
        .expect(409);
      await bob.get('/store').set('X-Store-Id', id).expect(404);
      await bob.delete(`/stores/${id}`).expect(200); // archiving twice is harmless
    });

    it('never archives the last active store', async () => {
      const active = (await bobStore()).body.data as { id: string }[];
      for (const s of active.slice(1))
        await bob.delete(`/stores/${s.id}`).expect(200);
      const res = await bob.delete(`/stores/${active[0].id}`).expect(409);
      expect(res.body.error.code).toBe('LAST_STORE');
      expect((await bobStore()).body.meta.total).toBe(1);
    });

    it('never moves a request to another store when the one it named is archived', async () => {
      const active = (await bobStore()).body.data as { id: string }[];
      expect(active).toHaveLength(1);
      await setLimit(w.tenantB, null);
      const added = await create(bob, 'Bee Newest').expect(201);
      await bob.delete(`/stores/${active[0].id}`).expect(200);
      // `bob` still names the archived store: not found, and NOT answered from the new one
      await bob.get('/store').expect(404);
      const named = await bob
        .get('/store')
        .set('X-Store-Id', added.body.data.id)
        .expect(200);
      expect(named.body.data.id).toBe(added.body.data.id);
      // the organization-wide view still reports the oldest store that is not archived as the primary one
      const current = await bob.get('/organizations/current').expect(200);
      expect(current.body.data.store.id).toBe(added.body.data.id);
    });
  });

  describe('domains', () => {
    let store: string;
    let d1: string;
    let d2: string;
    const base = () => `/stores/${store}/domains`;

    beforeAll(async () => {
      store = (await create(alice, 'Domain Shop').expect(201)).body.data.id;
    });

    it('adds a domain in its normalized form with DNS instructions and nothing verified', async () => {
      const res = await alice
        .post(base(), { domain: ' HTTPS://WWW.Electronics.COM/shop?x=1 ' })
        .expect(201);
      d1 = res.body.data.id;
      expect(res.body.data).toMatchObject({
        domain: 'www.electronics.com',
        isPrimary: false,
        verificationStatus: 'pending',
        routingStatus: 'pending',
        verifiedAt: null,
      });
      expect(res.body.data.dns.ownership).toMatchObject({
        type: 'TXT',
        name: '_storeforge-verify.www.electronics.com',
      });
      expect(res.body.data.dns.ownership.value).toMatch(
        /^storeforge-verify=[a-f0-9]{48}$/,
      );
      expect(res.body.data.dns.routing.a.value).toBe('76.76.21.21');
      expect(res.body.data.dns.routing.cname.value).toBe(
        'cname.vercel-dns.com',
      );
      expect(res.body.data.dns.hostingNote).toMatch(/Vercel/);
      expect(JSON.stringify(res.body)).not.toContain('verification_token');
    });

    it('rejects ports, invalid names, the platform domain, duplicates and unknown fields', async () => {
      await alice.post(base(), { domain: 'shop.com:8080' }).expect(400);
      await alice.post(base(), { domain: 'not a domain' }).expect(400);
      await alice.post(base(), { domain: 'localhost' }).expect(400);
      await alice.post(base(), { domain: '192.168.1.1' }).expect(400);
      await alice.post(base(), { domain: 'x'.repeat(64) + '.com' }).expect(400);
      const reserved = await alice
        .post(base(), { domain: 'shop.lvh.me' })
        .expect(400);
      expect(reserved.body.error.code).toBe('DOMAIN_RESERVED');
      const dup = await alice
        .post(base(), { domain: 'WWW.electronics.com.' })
        .expect(409);
      expect(dup.body.error.code).toBe('DOMAIN_EXISTS');
      await alice
        .post(base(), { domain: 'a.example.com', isPrimary: true })
        .expect(400);
    });

    it('cannot make an unverified domain primary', async () => {
      const res = await alice
        .patch(`${base()}/${d1}`, { isPrimary: true })
        .expect(409);
      expect(res.body.error.code).toBe('DOMAIN_NOT_VERIFIED');
    });

    it('keeps the domain unverified (and says why) when DNS has no record, or cannot answer', async () => {
      const own = vi
        .spyOn(verifier, 'checkOwnership')
        .mockResolvedValueOnce('lookup_failed');
      const route = vi.spyOn(verifier, 'checkRouting');
      const r1 = await alice.post(`${base()}/${d1}/verify`).expect(200);
      expect(r1.body.data.ownership).toBe('lookup_failed');
      expect(r1.body.data.domain.verificationStatus).toBe('pending');
      expect(route).not.toHaveBeenCalled(); // routing is only looked at once ownership is proven

      own.mockResolvedValueOnce('not_found');
      const r2 = await alice.post(`${base()}/${d1}/verify`).expect(200);
      expect(r2.body.data.ownership).toBe('not_found');
      expect(r2.body.data.domain.verificationStatus).toBe('failed');
      expect(r2.body.data.domain.routingStatus).toBe('pending');
      expect(r2.body.data.message).toMatch(/TXT/);
      vi.restoreAllMocks();
    });

    it('verifies ownership and reports routing separately', async () => {
      const own = vi
        .spyOn(verifier, 'checkOwnership')
        .mockResolvedValue('verified');
      const route = vi
        .spyOn(verifier, 'checkRouting')
        .mockResolvedValue('pending');
      const r = await alice.post(`${base()}/${d1}/verify`).expect(200);
      expect(r.body.data.ownership).toBe('verified');
      expect(r.body.data.domain).toMatchObject({
        verificationStatus: 'verified',
        routingStatus: 'pending', // verified is NOT live
      });
      expect(r.body.data.domain.verifiedAt).toBeTruthy();

      route.mockResolvedValueOnce('dns_detected');
      const r2 = await alice.post(`${base()}/${d1}/verify`).expect(200);
      expect(r2.body.data.ownership).toBe('already_verified');
      expect(r2.body.data.domain.routingStatus).toBe('dns_detected');
      expect(own).toHaveBeenCalledTimes(1); // not asked again once proven

      route.mockResolvedValueOnce('active');
      const r3 = await alice.post(`${base()}/${d1}/verify`).expect(200);
      expect(r3.body.data.domain.routingStatus).toBe('active');
      vi.restoreAllMocks();
    });

    it('allows one primary domain: a verified one, replacing the previous', async () => {
      vi.spyOn(verifier, 'checkOwnership').mockResolvedValue('verified');
      vi.spyOn(verifier, 'checkRouting').mockResolvedValue('pending');
      d2 = (await alice.post(base(), { domain: 'electronics.com' }).expect(201))
        .body.data.id;
      await alice.post(`${base()}/${d2}/verify`).expect(200);

      const first = await alice
        .patch(`${base()}/${d1}`, { isPrimary: true })
        .expect(200);
      expect(first.body.data.isPrimary).toBe(true);
      const swapped = await alice
        .patch(`${base()}/${d2}`, { isPrimary: true })
        .expect(200);
      expect(swapped.body.data.isPrimary).toBe(true);

      const list = (await alice.get(base()).expect(200)).body.data as {
        id: string;
        isPrimary: boolean;
      }[];
      expect(list.filter((d) => d.isPrimary).map((d) => d.id)).toEqual([d2]);
      expect(list[0].id).toBe(d2); // the primary comes first

      const view = await alice.get(`/stores/${store}`).expect(200);
      expect(view.body.data).toMatchObject({
        domainCount: 2,
        primaryDomain: 'electronics.com',
      });

      await alice.patch(`${base()}/${d2}`, { isPrimary: false }).expect(200);
      const none = (await alice.get(base()).expect(200)).body.data as {
        isPrimary: boolean;
      }[];
      expect(none.some((d) => d.isPrimary)).toBe(false);
      vi.restoreAllMocks();
    });

    it('makes the database refuse a forged primary or verified domain', async () => {
      const outcome = await t.db.asOwner(async (pg) => {
        // An INSERT cannot start a domain as verified or primary: the trigger resets those fields.
        const ins = await pg.query<{
          is_primary: boolean;
          verification_status: string;
        }>(
          `insert into store_domains (tenant_id, store_id, domain, verification_token, is_primary, verification_status, verified_at)
             values ($1, $2, 'forged.example.com', repeat('a', 32), true, 'verified', now())
             returning is_primary, verification_status`,
          [w.tenantA, store],
        );
        // ...and an UPDATE cannot make an unverified domain primary.
        const upd = await pg
          .query(
            `update store_domains set is_primary = true where domain = 'forged.example.com'`,
          )
          .then(
            () => 'updated',
            (e: Error) => e.message,
          );
        await pg.query(
          `delete from store_domains where domain = 'forged.example.com'`,
        );
        return { row: ins.rows[0], upd };
      });
      expect(outcome.row).toEqual({
        is_primary: false,
        verification_status: 'pending',
      });
      expect(outcome.upd).toMatch(/store_domains_primary_verified_check/);
    });

    it('lets another organization add the same name but never verify it while it is taken', async () => {
      vi.spyOn(verifier, 'checkOwnership').mockResolvedValue('verified');
      vi.spyOn(verifier, 'checkRouting').mockResolvedValue('pending');
      const bobStore = (await bob.get('/stores').expect(200)).body.data[0].id;

      // A has verified www.electronics.com: B is refused outright
      const taken = await bob
        .post(`/stores/${bobStore}/domains`, { domain: 'www.electronics.com' })
        .expect(409);
      expect(taken.body.error.code).toBe('DOMAIN_TAKEN');

      // an unverified claim by A does not block B, and B verifying it first wins
      const claimA = (
        await alice
          .post(base(), { domain: 'contested.example.com' })
          .expect(201)
      ).body.data.id;
      const claimB = (
        await bob
          .post(`/stores/${bobStore}/domains`, {
            domain: 'contested.example.com',
          })
          .expect(201)
      ).body.data.id;
      await bob
        .post(`/stores/${bobStore}/domains/${claimB}/verify`)
        .expect(200);
      const lost = await alice.post(`${base()}/${claimA}/verify`).expect(409);
      expect(lost.body.error.code).toBe('DOMAIN_TAKEN');
      const stillPending = (await alice.get(base()).expect(200)).body.data.find(
        (d: { id: string }) => d.id === claimA,
      );
      expect(stillPending.verificationStatus).not.toBe('verified');
      vi.restoreAllMocks();
    });

    it('scopes domain ids to their store and organization', async () => {
      const otherStore = w.storeA;
      await alice
        .patch(`/stores/${otherStore}/domains/${d1}`, { isPrimary: false })
        .expect(404);
      await alice.delete(`/stores/${otherStore}/domains/${d1}`).expect(404);
      await alice
        .post(`/stores/${otherStore}/domains/${d1}/verify`)
        .expect(404);
      await bob.delete(`${base()}/${d1}`).expect(404);
      await bob.patch(`${base()}/${d1}`, { isPrimary: false }).expect(404);
      await bob.post(`${base()}/${d1}/verify`).expect(404);
      await alice
        .patch(`${base()}/not-a-uuid`, { isPrimary: false })
        .expect(400);
    });

    it('requires store:manage for changes, and removes domains', async () => {
      await reader.get(`/stores/${w.storeA}/domains`).expect(200);
      await reader
        .post(`/stores/${w.storeA}/domains`, { domain: 'reader.example.com' })
        .expect(403);
      await alice.delete(`${base()}/${d2}`).expect(200);
      await alice.delete(`${base()}/${d2}`).expect(404);
      const list = (await alice.get(base()).expect(200)).body.data as {
        id: string;
      }[];
      expect(list.map((d) => d.id)).not.toContain(d2);
    });

    it('stops accepting domains at the safety bound', async () => {
      const s = (await create(alice, 'Bound Shop').expect(201)).body.data.id;
      for (let i = 0; i < 20; i++)
        await alice
          .post(`/stores/${s}/domains`, { domain: `d${i}.bound.example.com` })
          .expect(201);
      const res = await alice
        .post(`/stores/${s}/domains`, { domain: 'one-more.bound.example.com' })
        .expect(409);
      expect(res.body.error.code).toBe('DOMAIN_LIMIT_REACHED');
    });
  });

  describe('generated hostname and custom domain resolution', () => {
    let store: string;
    let subdomain: string;
    let slug: string;
    let domainId: string;
    const base = () => `/stores/${store}/domains`;
    const counts = async () =>
      (
        await t.db.asOwner((pg) =>
          pg.query<{ t: number; s: number }>(
            'select (select count(*)::int from tenants) as t, (select count(*)::int from stores) as s',
          ),
        )
      ).rows[0];
    const redirect = async () =>
      (await anonymous(t).get(`/public/hosts/${subdomain}`).expect(200)).body
        .data.redirectDomain;

    beforeAll(async () => {
      const res = await create(alice, 'Host Shop').expect(201);
      store = res.body.data.id;
      subdomain = res.body.data.subdomain;
      slug = res.body.data.slug;
      vi.spyOn(verifier, 'checkOwnership').mockResolvedValue('verified');
      vi.spyOn(verifier, 'checkRouting').mockResolvedValue('pending');
    });

    it('resolves the generated host, and an unverified custom domain resolves nothing', async () => {
      const gen = await anonymous(t)
        .get(`/public/hosts/${subdomain}`)
        .expect(200);
      expect(gen.body.data).toMatchObject({ slug, redirectDomain: null });
      domainId = (
        await alice.post(base(), { domain: 'www.hostshop.com' }).expect(201)
      ).body.data.id;
      await anonymous(t).get('/public/domains/www.hostshop.com').expect(404);
    });

    it('resolves a verified custom domain to the SAME store, without creating a tenant or store', async () => {
      const before = await counts();
      await alice.post(`${base()}/${domainId}/verify`).expect(200);
      const custom = await anonymous(t)
        .get('/public/domains/WWW.HostShop.com')
        .expect(200);
      const gen = await anonymous(t)
        .get(`/public/hosts/${subdomain}`)
        .expect(200);
      expect(custom.body.data).toMatchObject({
        slug: gen.body.data.slug,
        publicId: gen.body.data.publicId,
      });
      // the storefront itself is the same one: same data under the same slug
      await anonymous(t).get(`/public/storefronts/${slug}`).expect(200);
      expect(await counts()).toEqual(before);
      // a domain nobody verified, and look-alikes, resolve nothing
      await anonymous(t).get('/public/domains/hostshop.com').expect(404);
      await anonymous(t)
        .get('/public/domains/evil.www.hostshop.com')
        .expect(404);
      await anonymous(t).get('/public/domains/not%20a%20domain').expect(404);
    });

    it('redirects the generated address only when asked AND the domain is verified, primary and live', async () => {
      await alice
        .patch(`${base()}/${domainId}`, { isPrimary: true })
        .expect(200);
      expect(await redirect()).toBeNull(); // switch is off

      await alice
        .patch(`/stores/${store}`, { redirectToPrimaryDomain: true })
        .expect(200);
      // verified, but not live yet: never redirect to a domain that is not serving
      expect(await redirect()).toBeNull();

      vi.spyOn(verifier, 'checkRouting').mockResolvedValue('active');
      await alice.post(`${base()}/${domainId}/verify`).expect(200);
      expect(await redirect()).toBe('www.hostshop.com');
      // the custom host itself never redirects, and the fallback address still resolves
      const custom = await anonymous(t)
        .get('/public/domains/www.hostshop.com')
        .expect(200);
      expect(custom.body.data.redirectDomain).toBeNull();

      await alice
        .patch(`${base()}/${domainId}`, { isPrimary: false })
        .expect(200);
      expect(await redirect()).toBeNull(); // no primary, no redirect
    });

    it('stops serving both hosts while the store is archived, and brings them back on restore', async () => {
      await alice.delete(`/stores/${store}`).expect(200);
      await anonymous(t).get(`/public/hosts/${subdomain}`).expect(404);
      await anonymous(t).get('/public/domains/www.hostshop.com').expect(404);
      await anonymous(t).get(`/public/storefronts/${slug}`).expect(404);
      await alice.post(`/stores/${store}/restore`).expect(200);
      await anonymous(t).get(`/public/hosts/${subdomain}`).expect(200);
      await anonymous(t).get('/public/domains/www.hostshop.com').expect(200);
    });

    it('stops serving a custom domain when the store or organization is suspended', async () => {
      await t.db.asOwner((pg) =>
        pg.query("update stores set status = 'suspended' where id = $1", [
          store,
        ]),
      );
      await anonymous(t).get('/public/domains/www.hostshop.com').expect(404);
      await t.db.asOwner((pg) =>
        pg.query("update stores set status = 'active' where id = $1", [store]),
      );
      await anonymous(t).get('/public/domains/www.hostshop.com').expect(200);
      await t.db.asOwner((pg) =>
        pg.query("update tenants set status = 'suspended' where id = $1", [
          w.tenantA,
        ]),
      );
      await anonymous(t).get('/public/domains/www.hostshop.com').expect(404);
      await t.db.asOwner((pg) =>
        pg.query("update tenants set status = 'active' where id = $1", [
          w.tenantA,
        ]),
      );
    });

    it('stops serving a removed domain and keeps the generated address as the fallback', async () => {
      await alice.delete(`${base()}/${domainId}`).expect(200);
      await anonymous(t).get('/public/domains/www.hostshop.com').expect(404);
      await anonymous(t).get(`/public/hosts/${subdomain}`).expect(200);
    });
  });
});
