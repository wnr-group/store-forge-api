import { sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { errorChain } from '../src/common/db-errors.js';
import { rowsOf } from '../src/database/database.service.js';
import {
  asUser,
  createTestDb,
  createUser,
  migrationsAvailable,
  type TestDb,
} from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

const DAY = 86_400;
const epoch = (offsetSeconds = 0) =>
  Math.floor(Date.now() / 1000) + offsetSeconds;

/**
 * The money rules of automatic recurring billing live in SQL (migration 0093), so they are tested there, called the way the application
 * calls them: as a signed-in user (row level security enforced) or, for what only the server may do, with no user at all.
 */
describe.skipIf(!migrationsAvailable)(
  'Recurring subscriptions: database rules (e2e)',
  () => {
    let db: TestDb;
    let w: World;
    let n = 0;
    let growth: string; // plan id, 999.00 / month, 9990.00 / year, no trial
    let trial: string; // plan id, 499.00 / month, 14 trial days
    // 999.00 + 18% GST: one fixed Razorpay amount, split on the invoice with the rate saved at creation.
    const TOTAL = 117_882;
    const SUBTOTAL = 99_900;
    const TAX = 17_982;

    const owner = <T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ) => db.asOwner(async (pg) => (await pg.query<T>(text, params)).rows);

    /** Calls a SQL function as a user, or as the application with no user (`null`). */
    const call = <T = Record<string, unknown>>(
      userId: string | null,
      query: SQL,
    ): Promise<T> => {
      const run = async (tx: Parameters<Parameters<typeof asUser>[2]>[0]) =>
        rowsOf<{ r: T }>(await tx.execute(query))[0].r;
      return userId ? asUser(db, userId, run) : db.service.withPublic(run);
    };
    const fails = async (p: Promise<unknown>, code: string) => {
      const error = await p.then(
        () => null,
        (e: unknown) => e,
      );
      expect(error, `expected ${code}`).not.toBeNull();
      expect(String(errorChain(error))).toContain(code);
    };

    const begin = (
      userId: string,
      tenant: string,
      plan = 'rec-growth',
      interval = 'monthly',
    ) =>
      call<Summary>(
        userId,
        sql`select public.billing_subscription_begin(${tenant}::uuid, ${plan}, ${interval}) as r`,
      );
    const attach = async (id: string, rzp: string) => {
      await call(
        null,
        sql`select public.billing_subscription_attach(${id}::uuid, 'plan_rz', ${rzp}, 'created') as r`,
      );
    };
    const event = (
      type: string,
      at: number,
      s: Record<string, unknown>,
      pay: Record<string, unknown> | null = null,
    ) =>
      call<{ result: string; status?: string; charge?: string }>(
        null,
        sql`select public.billing_subscription_apply_event(${type}, ${new Date(at * 1000).toISOString()}::timestamptz,
          ${JSON.stringify(s)}::jsonb, ${pay ? JSON.stringify(pay) : null}::jsonb) as r`,
      );
    const rzSub = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      plan_id: 'plan_rz',
      status: 'active',
      customer_id: 'cust_1',
      paid_count: 1,
      current_start: epoch(),
      current_end: epoch(30 * DAY),
      charge_at: epoch(30 * DAY),
      ...over,
    });
    const rzPay = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      amount: TOTAL,
      currency: 'INR',
      status: 'captured',
      method: 'upi',
      created_at: epoch(),
      ...over,
    });

    type Summary = {
      id: string;
      razorpayPlanId: string | null;
      razorpaySubscriptionId: string | null;
      totalMinor: number;
      subtotalMinor: number;
      taxMinor: number;
      taxRateBps: number;
      totalCount: number;
      startAt: number | null;
      isTrial: boolean;
      status: string;
      cancelStale: string[];
    };

    /** Puts organization A on the paid plan, paid until `days` from now. */
    const paidUntil = (days: number, status = 'active') =>
      owner(
        `update public.tenant_subscriptions set plan_id = $1, status = $4, billing_interval = 'monthly', trial_ends_at = null,
           cancel_at_period_end = false, canceled_at = null,
           current_period_start = now() + ($2 || ' days')::interval - interval '1 month',
           current_period_end = now() + ($2 || ' days')::interval where tenant_id = $3`,
        [growth, String(days), w.tenantA, status],
      );
    const subscriptionOf = async (tenant = w.tenantA) =>
      (
        await owner<{
          status: string;
          current_period_end: Date;
          trial_ends_at: Date | null;
          cancel_at_period_end: boolean;
        }>(
          `select status, current_period_end, trial_ends_at, cancel_at_period_end from public.tenant_subscriptions where tenant_id = $1`,
          [tenant],
        )
      )[0];
    /** Clears the automatic subscriptions and any open invoice. Paid invoices stay (they are immutable); tests use distinct periods. */
    const reset = async () => {
      await owner(`delete from public.billing_subscription_charges`);
      await owner(`delete from public.billing_subscriptions`);
      await owner(
        `update public.billing_invoices set status = 'void', voided_at = now(), void_reason = 'test' where tenant_id = $1 and status = 'open'`,
        [w.tenantA],
      );
    };

    beforeAll(async () => {
      db = await createTestDb();
      w = await seedWorld(db);
      await owner(`update public.billing_settings set tax_rate_bps = 1800`);
      growth = (
        await owner<{ id: string }>(
          `insert into public.plans (code, name, monthly_price_minor, yearly_price_minor, trial_days)
           values ('rec-growth', 'Rec Growth', 99900, 999000, 0) returning id`,
        )
      )[0].id;
      trial = (
        await owner<{ id: string }>(
          `insert into public.plans (code, name, monthly_price_minor, yearly_price_minor, trial_days)
           values ('rec-trial', 'Rec Trial', 49900, 499000, 14) returning id`,
        )
      )[0].id;
    }, 180_000);

    beforeEach(reset);

    afterAll(async () => {
      await db?.close?.();
    });

    it('prices a plan GST-inclusive and saves the rate with the subscription', async () => {
      await paidUntil(10);
      const s = await begin(w.alice, w.tenantA);
      expect(s).toMatchObject({
        subtotalMinor: SUBTOTAL,
        taxMinor: TAX,
        totalMinor: TOTAL,
        taxRateBps: 1800,
        totalCount: 120,
        status: 'draft',
        isTrial: false,
      });
      // The first charge is scheduled for the end of the period already paid, so nothing is charged twice.
      const end = Math.floor(
        (await subscriptionOf()).current_period_end.getTime() / 1000,
      );
      expect(Math.abs((s.startAt ?? 0) - end)).toBeLessThanOrEqual(1);
      // A later GST change does not touch it.
      await owner(`update public.billing_settings set tax_rate_bps = 500`);
      const same = await begin(w.alice, w.tenantA);
      expect(same.id).not.toBe(s.id); // priced afresh at the new rate: a NEW draft
      expect(same.taxRateBps).toBe(500);
      await owner(`update public.billing_settings set tax_rate_bps = 1800`);
      expect(
        (
          await owner<{ tax_rate_bps: number; total_minor: string }>(
            `select tax_rate_bps, total_minor from public.billing_subscriptions where id = $1`,
            [s.id],
          )
        )[0],
      ).toMatchObject({ tax_rate_bps: 1800 });
    });

    it('yearly subscriptions allow 10 cycles; asking again reuses the draft; a Razorpay plan is remembered per amount', async () => {
      await paidUntil(10);
      const y = await begin(w.alice, w.tenantA, 'rec-growth', 'yearly');
      expect(y.totalCount).toBe(10);
      expect((await begin(w.alice, w.tenantA, 'rec-growth', 'yearly')).id).toBe(
        y.id,
      );
      const first = await call<string>(
        null,
        sql`select public.billing_subscription_plan_attach(${growth}::uuid, 'yearly', ${y.totalMinor}::bigint, 'INR', 'plan_FIRST') as r`,
      );
      const second = await call<string>(
        null,
        sql`select public.billing_subscription_plan_attach(${growth}::uuid, 'yearly', ${y.totalMinor}::bigint, 'INR', 'plan_SECOND') as r`,
      );
      expect([first, second]).toEqual(['plan_FIRST', 'plan_FIRST']); // first writer wins
      expect(
        (await begin(w.alice, w.tenantA, 'rec-growth', 'yearly'))
          .razorpayPlanId,
      ).toBe('plan_FIRST');
      // A different amount (a price or tax change) needs a different Razorpay plan.
      const other = await call<string>(
        null,
        sql`select public.billing_subscription_plan_attach(${growth}::uuid, 'yearly', 1::bigint, 'INR', 'plan_OTHER') as r`,
      );
      expect(other).toBe('plan_OTHER');
    });

    it('authorization alone extends nothing; a verified charge books one invoice and extends the period, once', async () => {
      await paidUntil(10);
      const before = await subscriptionOf();
      const s = await begin(w.alice, w.tenantA);
      await attach(s.id, 'sub_A1');
      const notes = { storeforgeSubscriptionId: s.id };

      const auth = await event(
        'subscription.authenticated',
        epoch(),
        rzSub('sub_A1', { status: 'authenticated', paid_count: 0, notes }),
      );
      expect(auth).toMatchObject({
        result: 'applied',
        status: 'authenticated',
      });
      const afterAuth = await subscriptionOf();
      expect(afterAuth.current_period_end.getTime()).toBe(
        before.current_period_end.getTime(),
      );
      // Nothing was collected, so no invoice and no payment exist yet.
      expect(
        (
          await owner<{ n: number }>(
            `select count(*) n from public.billing_payments where razorpay_subscription_id = 'sub_A1'`,
          )
        )[0].n,
      ).toBe(0);

      const at = epoch(60);
      const charged = await event(
        'subscription.charged',
        at,
        rzSub('sub_A1', {
          current_start: epoch(10 * DAY),
          current_end: epoch(40 * DAY),
        }),
        rzPay('pay_A1'),
      );
      expect(charged).toMatchObject({ result: 'applied', charge: 'recorded' });
      // Redelivery of the same event, and of the same payment under another event: nothing doubles.
      await event(
        'subscription.charged',
        at,
        rzSub('sub_A1', {
          current_start: epoch(10 * DAY),
          current_end: epoch(40 * DAY),
        }),
        rzPay('pay_A1'),
      );
      await event(
        'subscription.charged',
        at + 5,
        rzSub('sub_A1', {
          current_start: epoch(10 * DAY),
          current_end: epoch(40 * DAY),
        }),
        rzPay('pay_A1'),
      );
      const rows = await owner<{
        number: string;
        subtotal_minor: number;
        tax_minor: number;
        total_minor: number;
        tax_rate_bps: number;
        status: string;
        period_end: Date;
      }>(
        `select i.number, i.subtotal_minor, i.tax_minor, i.total_minor, i.tax_rate_bps, i.status, i.period_end
           from public.billing_invoices i join public.billing_payments p on p.invoice_id = i.id where p.razorpay_payment_id = 'pay_A1'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        subtotal_minor: SUBTOTAL,
        tax_minor: TAX,
        total_minor: TOTAL,
        tax_rate_bps: 1800,
        status: 'paid',
      });
      const sub = await subscriptionOf();
      expect(sub.status).toBe('active');
      expect(sub.current_period_end.getTime()).toBeGreaterThan(
        before.current_period_end.getTime() + 25 * DAY * 1000,
      );
    });

    it('refuses a charge whose amount is not the subscription amount, and ignores an unknown subscription', async () => {
      await paidUntil(10);
      const s = await begin(w.alice, w.tenantA);
      await attach(s.id, 'sub_A2');
      await fails(
        event(
          'subscription.charged',
          epoch(),
          rzSub('sub_A2'),
          rzPay('pay_A2', { amount: 100 }),
        ),
        'amount_mismatch',
      );
      expect(
        await event(
          'subscription.charged',
          epoch(),
          rzSub('sub_NOT_OURS'),
          rzPay('pay_X'),
        ),
      ).toMatchObject({ result: 'unknown_subscription' });
    });

    it('applies events in any order: an older event never moves the status back, a finished subscription never restarts', async () => {
      await paidUntil(10);
      const s = await begin(w.alice, w.tenantA);
      await attach(s.id, 'sub_A3');
      const t0 = epoch();
      await event(
        'subscription.activated',
        t0 + 20,
        rzSub('sub_A3', { status: 'active' }),
      );
      // A "pending" notice that was actually sent BEFORE the activation arrives late.
      expect(
        await event(
          'subscription.pending',
          t0 + 10,
          rzSub('sub_A3', { status: 'pending' }),
        ),
      ).toMatchObject({ status: 'active' });
      await event(
        'subscription.cancelled',
        t0 + 30,
        rzSub('sub_A3', { status: 'cancelled' }),
      );
      expect(
        await event(
          'subscription.activated',
          t0 + 40,
          rzSub('sub_A3', { status: 'active' }),
        ),
      ).toMatchObject({ status: 'cancelled' });
    });

    it('a failed charge marks the plan past due; when Razorpay gives up a manual invoice is issued; fixing the card pays it off', async () => {
      await paidUntil(1);
      const s = await begin(w.alice, w.tenantA);
      await attach(s.id, 'sub_A4');
      const t0 = epoch();
      await event('subscription.activated', t0, rzSub('sub_A4'));
      await event(
        'subscription.pending',
        t0 + 10,
        rzSub('sub_A4', { status: 'pending' }),
      );
      expect((await subscriptionOf()).status).toBe('past_due');
      await event(
        'subscription.halted',
        t0 + 20,
        rzSub('sub_A4', { status: 'halted' }),
      );
      const open = await owner<{ id: string }>(
        `select id from public.billing_invoices where tenant_id = $1 and status = 'open'`,
        [w.tenantA],
      );
      expect(open).toHaveLength(1); // the hand-payment fallback, with the usual due date and grace
      // The customer updates the card at Razorpay: the charge goes through and replaces the open invoice.
      await event(
        'subscription.activated',
        t0 + 30,
        rzSub('sub_A4', { status: 'active' }),
      );
      await event(
        'subscription.charged',
        t0 + 40,
        rzSub('sub_A4', {
          current_start: epoch(DAY),
          current_end: epoch(31 * DAY),
        }),
        rzPay('pay_A4'),
      );
      expect(
        await owner(
          `select 1 from public.billing_invoices where tenant_id = $1 and status = 'open'`,
          [w.tenantA],
        ),
      ).toHaveLength(0);
      expect((await subscriptionOf()).status).toBe('active');
    });

    it('does not send manual renewal invoices while Razorpay collects, and issues one when it gives up', async () => {
      await paidUntil(2);
      const s = await begin(w.alice, w.tenantA);
      await attach(s.id, 'sub_A5');
      await event(
        'subscription.authenticated',
        epoch(),
        rzSub('sub_A5', { status: 'authenticated', paid_count: 0 }),
      );
      const open = () =>
        owner(
          `select 1 from public.billing_invoices where tenant_id = $1 and status = 'open'`,
          [w.tenantA],
        );
      await call(null, sql`select public.billing_run_scheduled() as r`);
      expect(await open()).toHaveLength(0); // the renewal is due in 2 days, but Razorpay collects it
      await event(
        'subscription.halted',
        epoch() + 10,
        rzSub('sub_A5', { status: 'halted' }),
      );
      // Automatic collection stopped: the customer can pay by hand, and the usual due date and grace period apply.
      expect(await open()).toHaveLength(1);
      expect((await subscriptionOf()).status).toBe('past_due');
    });

    it('keeps tenants apart and keeps server-only functions away from customers', async () => {
      await paidUntil(10);
      await fails(begin(w.bob, w.tenantA), 'not_found'); // another organization's Owner
      await fails(begin(w.members.writer, w.tenantA), 'not_found'); // a member who is not the Owner
      const s = await begin(w.alice, w.tenantA);
      await attach(s.id, 'sub_A6');
      await fails(
        call(
          w.alice,
          sql`select public.billing_subscription_current(${w.tenantB}::uuid) as r`,
        ),
        'not_found',
      );
      await fails(
        call(
          w.bob,
          sql`select public.billing_subscription_mark_cancel(${w.tenantA}::uuid) as r`,
        ),
        'not_found',
      );
      // A customer cannot post events, attach plans or read the stale list: only the application with no user can.
      await fails(
        call(
          w.alice,
          sql`select public.billing_subscription_apply_event('subscription.charged', now(), '{"id":"sub_A6"}'::jsonb, null) as r`,
        ),
        'forbidden',
      );
      await fails(
        call(
          w.alice,
          sql`select public.billing_subscription_plan_attach(${growth}::uuid, 'monthly', 1::bigint, 'INR', 'plan_EVIL') as r`,
        ),
        'forbidden',
      );
      await fails(
        call(w.alice, sql`select public.billing_subscription_stale(5) as r`),
        'forbidden',
      );
      // And the tables themselves are not writable.
      await fails(
        asUser(db, w.alice, async (tx) => {
          await tx.execute(
            sql`update public.billing_subscriptions set total_minor = 1 where id = ${s.id}::uuid`,
          );
        }),
        'permission denied',
      );
    });

    it('cancelling keeps access until the paid period ends, then access ends; asking twice changes nothing', async () => {
      await paidUntil(10);
      const s = await begin(w.alice, w.tenantA);
      await attach(s.id, 'sub_A7');
      await event('subscription.activated', epoch(), rzSub('sub_A7'));
      const target = await call<{ razorpaySubscriptionIds: string[] }>(
        w.alice,
        sql`select public.billing_subscription_cancel_target(${w.tenantA}::uuid) as r`,
      );
      expect(target.razorpaySubscriptionIds).toEqual(['sub_A7']);
      await call(
        w.alice,
        sql`select public.billing_subscription_mark_cancel(${w.tenantA}::uuid) as r`,
      );
      await call(
        w.alice,
        sql`select public.billing_subscription_mark_cancel(${w.tenantA}::uuid) as r`,
      );
      let sub = await subscriptionOf();
      expect(sub).toMatchObject({
        status: 'active',
        cancel_at_period_end: true,
      });
      await call(null, sql`select public.billing_run_scheduled() as r`);
      expect((await subscriptionOf()).status).toBe('active'); // still paid for
      await owner(
        `update public.tenant_subscriptions set current_period_end = now() - interval '1 minute' where tenant_id = $1`,
        [w.tenantA],
      );
      await call(null, sql`select public.billing_run_scheduled() as r`);
      sub = await subscriptionOf();
      expect(sub.status).toBe('expired'); // can be bought again, unlike a Platform Admin's "canceled"
    });

    it('offers reauthorization near the cycle limit and schedules it after the last cycle', async () => {
      await paidUntil(10);
      const s = await begin(w.alice, w.tenantA);
      await attach(s.id, 'sub_A8');
      await event(
        'subscription.activated',
        epoch(),
        rzSub('sub_A8', { paid_count: 10, charge_at: epoch(10 * DAY) }),
      );
      await fails(begin(w.alice, w.tenantA), 'already_automatic');
      await owner(
        `update public.billing_subscriptions set paid_count = 116 where id = $1`,
        [s.id],
      );
      const cur = await call<{
        reauthorizeDue: boolean;
        remainingCount: number;
      }>(
        w.alice,
        sql`select public.billing_subscription_current(${w.tenantA}::uuid) as r`,
      );
      expect(cur).toMatchObject({ reauthorizeDue: true, remainingCount: 4 });
      const next = await begin(w.alice, w.tenantA);
      expect(next.id).not.toBe(s.id);
      // 4 cycles still to charge: the successor starts 4 months after the next charge, never overlapping.
      const nextCharge = await owner<{ n: Date }>(
        `select next_charge_at n from public.billing_subscriptions where id = $1`,
        [s.id],
      );
      const expected = new Date(nextCharge[0].n);
      expected.setUTCMonth(expected.getUTCMonth() + 4);
      expect(
        Math.abs((next.startAt ?? 0) - expected.getTime() / 1000),
      ).toBeLessThan(3 * DAY);
    });

    describe('sign-up before the organization exists', () => {
      const newBuyer = async (planCode: string) => {
        const id = await createUser(
          db,
          `buyer${++n}@example.test`,
          `Buyer ${n}`,
        );
        const order = await call<{ signupId: string; status: string }>(
          id,
          sql`select public.signup_prepare(${planCode}, 'monthly') as r`,
        );
        const s = await call<Summary>(
          id,
          sql`select public.signup_subscription_begin(${order.signupId}::uuid) as r`,
        );
        return { id, order, s };
      };
      const provision = (userId: string, signupId: string, slug: string) =>
        call<{ tenant_id: string; created: boolean }>(
          userId,
          sql`select public.signup_provision(${signupId}::uuid, ${slug}, ${slug}, null) as r`,
        );

      it('does not create the organization on the browser alone: only a verified authorization releases it', async () => {
        const { id, order, s } = await newBuyer('rec-trial');
        await attach(s.id, 'sub_S1');
        await fails(
          provision(id, order.signupId, `shop-nine-${n}`),
          'payment_required',
        );
        // "created" is not an authorization.
        await event(
          'subscription.created',
          epoch(),
          rzSub('sub_S1', { status: 'created', paid_count: 0 }),
        );
        await fails(
          provision(id, order.signupId, `shop-nine-${n}`),
          'payment_required',
        );
      });

      it('a trial starts access now and the first regular charge at the end of the trial, never before', async () => {
        const { id, order, s } = await newBuyer('rec-trial');
        expect(s).toMatchObject({ isTrial: true, totalMinor: 58_882 });
        const days = ((s.startAt ?? 0) - epoch()) / DAY;
        expect(days).toBeGreaterThan(13.9);
        expect(days).toBeLessThan(14.1);
        await attach(s.id, 'sub_S2');
        await event(
          'subscription.authenticated',
          epoch(),
          rzSub('sub_S2', {
            status: 'authenticated',
            paid_count: 0,
            notes: { storeforgeSubscriptionId: s.id },
          }),
        );
        const made = await provision(id, order.signupId, `trial-shop-${n}`);
        expect(made.created).toBe(true);
        const sub = await subscriptionOf(made.tenant_id);
        expect(sub.status).toBe('trialing');
        // No payment, no invoice for a trial.
        expect(
          await owner(
            `select 1 from public.billing_invoices where tenant_id = $1`,
            [made.tenant_id],
          ),
        ).toHaveLength(0);
        expect(
          (
            await owner<{ tenant_id: string }>(
              `select tenant_id from public.billing_subscriptions where id = $1`,
              [s.id],
            )
          )[0].tenant_id,
        ).toBe(made.tenant_id);
        // The regular charge arrives at the end of the trial: the trial ends, the period starts, one invoice.
        await event(
          'subscription.charged',
          epoch(15 * DAY),
          rzSub('sub_S2', {
            current_start: epoch(14 * DAY),
            current_end: epoch(44 * DAY),
          }),
          rzPay('pay_S2', { amount: 58_882 }),
        );
        const after = await subscriptionOf(made.tenant_id);
        expect(after.status).toBe('active');
        expect(after.trial_ends_at).toBeNull();
        expect(
          await owner(
            `select 1 from public.billing_invoices where tenant_id = $1 and status = 'paid'`,
            [made.tenant_id],
          ),
        ).toHaveLength(1);
        // Provisioning twice makes nothing new.
        expect(
          (await provision(id, order.signupId, `trial-shop-${n}`)).created,
        ).toBe(false);
      });

      it('with no trial the organization waits for the first charge, and a charge that came first is booked at provisioning', async () => {
        const { id, order, s } = await newBuyer('rec-growth');
        expect(s.isTrial).toBe(false);
        await attach(s.id, 'sub_S3');
        // Razorpay reports the charge and activation before the person has chosen a store name.
        await event(
          'subscription.charged',
          epoch(),
          rzSub('sub_S3', { notes: { storeforgeSubscriptionId: s.id } }),
          rzPay('pay_S3'),
        );
        expect(
          (
            await owner<{ n: number }>(
              `select count(*) n from public.billing_subscription_charges where razorpay_payment_id = 'pay_S3' and booked_at is null`,
            )
          )[0].n,
        ).toBe(1);
        const made = await provision(id, order.signupId, `paid-shop-${n}`);
        const inv = await owner<{ total_minor: number; status: string }>(
          `select total_minor, status from public.billing_invoices where tenant_id = $1`,
          [made.tenant_id],
        );
        expect(inv).toEqual([{ total_minor: TOTAL, status: 'paid' }]);
        expect((await subscriptionOf(made.tenant_id)).status).toBe('active');
      });
    });
  },
);
