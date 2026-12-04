import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLAN_SEEDS, seedPlans } from '../scripts/lib/plan-seed.js';
import { anonymous, as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

describe.skipIf(!migrationsAvailable)('starter plan seed (e2e)', () => {
  let t: TestApp;
  let w: World;

  beforeAll(async () => {
    const db = await createTestDb();
    w = await seedWorld(db);
    t = await createTestApp(db);
  });
  afterAll(async () => {
    await t?.close();
    await t?.db.close();
  });

  it('creates the plans with their store limits, and a second run changes nothing', async () => {
    const first = await t.db.asOwner((pg) => seedPlans(drizzle(pg)));
    expect(first).toEqual(
      PLAN_SEEDS.map((p) => ({ code: p.code, created: true })),
    );
    // An admin edit survives a re-run.
    await t.db.asOwner((pg) =>
      pg.query(
        "update plans set monthly_price_minor = 12345 where code = 'growth'",
      ),
    );
    const second = await t.db.asOwner((pg) => seedPlans(drizzle(pg)));
    expect(second.every((r) => !r.created)).toBe(true);
    const counts = await t.db.asOwner((pg) =>
      pg.query<{ price: number; n: number }>(
        `select (select monthly_price_minor from plans where code = 'growth')::int as price,
                (select count(*) from plan_limits pl join plans p on p.id = pl.plan_id where p.code = 'starter')::int as n`,
      ),
    );
    expect(counts.rows[0]).toEqual({ price: 12345, n: 3 });
  });

  it('shows the plans publicly with how many stores each allows', async () => {
    const res = await anonymous(t).get('/public/plans').expect(200);
    const stores = Object.fromEntries(
      (
        res.body.data as {
          code: string;
          limits: { key: string; value: number | null }[];
        }[]
      )
        .filter((p) => PLAN_SEEDS.some((s) => s.code === p.code))
        .map((p) => [p.code, p.limits.find((l) => l.key === 'stores')?.value]),
    );
    expect(stores).toEqual({ starter: 1, growth: 3, business: 10 });
  });

  it('enforces the plan: a Starter organization gets one store only', async () => {
    const sup = await as(t, w.superAdmin);
    const plans = (await sup.get('/platform/plans').expect(200)).body.data as {
      id: string;
      code: string;
    }[];
    const starter = plans.find((p) => p.code === 'starter')!;
    await sup
      .put(`/platform/organizations/${w.tenantA}/subscription`, {
        planId: starter.id,
      })
      .expect(200);
    const alice = await as(t, w.alice);
    const refused = await alice
      .post('/stores', { name: 'Second Shop' })
      .expect(403);
    expect(refused.body.error.code).toBe('PLAN_LIMIT_REACHED');
    const usage = (await alice.get('/stores/usage').expect(200)).body.data;
    expect(usage).toMatchObject({
      planName: 'Starter',
      used: 1,
      max: 1,
      canCreate: false,
    });

    const growth = plans.find((p) => p.code === 'growth')!;
    await sup
      .put(`/platform/organizations/${w.tenantA}/subscription`, {
        planId: growth.id,
      })
      .expect(200);
    await alice.post('/stores', { name: 'Second Shop' }).expect(201);
  });
});
