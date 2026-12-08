import { createHmac } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Read when the application module is loaded, so they must be set before anything is imported.
const ENV = vi.hoisted(() => {
  const env = {
    RAZORPAY_PLATFORM_KEY_ID: 'rzp_test_PlatformKey01',
    RAZORPAY_PLATFORM_KEY_SECRET: 'platform-secret-0123456789',
    RAZORPAY_PLATFORM_WEBHOOK_SECRET: 'platform-webhook-0123456789',
    CRON_SECRET: 'cron-secret-0123456789-0123456789-0123',
  };
  Object.assign(process.env, env);
  return env;
});

import { as, createTestApp, type TestApp } from './support/app.js';
import { FakeRazorpay } from './support/fake-razorpay.js';
import {
  createTestDb,
  createUser,
  migrationsAvailable,
} from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
const DAY = 86_400;
const epoch = (offset = 0) => Math.floor(Date.now() / 1000) + offset;

/**
 * Automatic recurring billing through the API: the customer authorizes recurring payments in Razorpay Checkout, and only Razorpay's verified
 * events (never the browser) activate the plan and extend a period. Razorpay is a stand-in (test/support/fake-razorpay.ts): it proves OUR
 * code against Razorpay's documented shapes, not Razorpay itself. The real recurring cycle needs Razorpay Test Mode.
 */
describe.skipIf(!migrationsAvailable)(
  'Recurring subscriptions through the API (e2e)',
  () => {
    let t: TestApp;
    let w: World;
    let fake: FakeRazorpay;
    let sup: Client;
    let alice: Client;
    let bob: Client;
    let n = 0;
    const TOTAL = 117_882; // 999.00 + 18% GST

    const owner = <T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ) => t.db.asOwner(async (pg) => (await pg.query<T>(text, params)).rows);

    const checkoutSig = (paymentId: string, subscriptionId: string) =>
      createHmac('sha256', ENV.RAZORPAY_PLATFORM_KEY_SECRET)
        .update(`${paymentId}|${subscriptionId}`)
        .digest('hex');

    const webhook = (
      event: Record<string, unknown>,
      id: string,
      secret?: string,
    ) => {
      const raw = JSON.stringify(event);
      const signature = createHmac(
        'sha256',
        secret ?? ENV.RAZORPAY_PLATFORM_WEBHOOK_SECRET,
      )
        .update(raw)
        .digest('hex');
      return request(t.app.getHttpServer())
        .post('/api/v1/webhooks/billing/razorpay')
        .set('Content-Type', 'application/json')
        .set('X-Forwarded-For', `10.7.${Math.floor(++n / 250)}.${n % 250}`)
        .set('X-Razorpay-Signature', signature)
        .set('X-Razorpay-Event-Id', id)
        .send(raw);
    };

    /** A subscription event as Razorpay sends it, taken from the fake's own record of the subscription. */
    const subEvent = (
      type: string,
      subId: string,
      payment?: Record<string, unknown>,
    ) => {
      const sub = fake.subscriptions.get(subId)!;
      return {
        event: type,
        created_at: epoch(),
        payload: {
          subscription: { entity: { ...sub } },
          ...(payment ? { payment: { entity: payment } } : {}),
        },
      };
    };
    const razorpayPays = (
      subId: string,
      amount = TOTAL,
      status = 'captured',
    ) => {
      const id = `pay_SUB${String(++n).padStart(6, '0')}`;
      const payment = {
        id,
        order_id: `order_SUB${n}`,
        invoice_id: `inv_SUB${n}`,
        amount,
        currency: 'INR',
        status,
        method: 'upi',
        created_at: epoch(),
      };
      fake.payments.set(id, payment as never);
      return payment;
    };
    const periodEnd = async (tenant = w.tenantA) =>
      (
        await owner<{
          current_period_end: Date;
          status: string;
          trial_ends_at: Date | null;
        }>(
          `select current_period_end, status, trial_ends_at from public.tenant_subscriptions where tenant_id = $1`,
          [tenant],
        )
      )[0];
    const paidPeriods = async () =>
      (
        await owner<{ n: number }>(
          `select count(*) n from public.billing_invoices where tenant_id = $1 and status = 'paid'`,
          [w.tenantA],
        )
      )[0].n;

    beforeAll(async () => {
      const db = await createTestDb();
      w = await seedWorld(db);
      fake = new FakeRazorpay(
        ENV.RAZORPAY_PLATFORM_KEY_ID,
        ENV.RAZORPAY_PLATFORM_KEY_SECRET,
      );
      vi.spyOn(globalThis, 'fetch').mockImplementation(((
        input: unknown,
        init?: unknown,
      ) =>
        String(input).includes('api.razorpay.com')
          ? fake.fetch(input as never, init as never)
          : Promise.reject(
              new TypeError('no network in tests'),
            )) as typeof fetch);
      t = await createTestApp(db);
      await owner(`update public.billing_settings set tax_rate_bps = 1800`);
      sup = await as(t, w.superAdmin);
      const features = {
        catalog_management: true,
        order_management: true,
        storefront_design: true,
      };
      await sup
        .post('/platform/plans', {
          code: 'growth',
          name: 'Growth',
          monthlyPrice: '999',
          yearlyPrice: '9990',
          features,
        })
        .expect(201);
      await sup
        .post('/platform/plans', {
          code: 'trialpro',
          name: 'Trial Pro',
          monthlyPrice: '499',
          yearlyPrice: '4990',
          trialDays: 14,
          features,
        })
        .expect(201);
      alice = await as(t, w.alice, w.tenantA);
      bob = await as(t, w.bob, w.tenantB);
      const growth = (
        await owner<{ id: string }>(
          `select id from public.plans where code = 'growth'`,
        )
      )[0].id;
      await owner(
        `update public.tenant_subscriptions set plan_id = $1, status = 'active', billing_interval = 'monthly', trial_ends_at = null,
           current_period_start = now() - interval '20 days', current_period_end = now() + interval '10 days' where tenant_id = $2`,
        [growth, w.tenantA],
      );
    }, 180_000);

    afterAll(async () => {
      vi.restoreAllMocks();
      await t?.app?.close();
    });

    let subId = '';

    it('an owner sets up automatic renewal: the plan is created once, the first charge waits for the end of the paid period, nothing changes yet', async () => {
      const before = await periodEnd();
      const r = await alice
        .post('/billing/subscription', {
          planCode: 'growth',
          interval: 'monthly',
        })
        .expect(200);
      const intent = r.body.data as Record<string, unknown>;
      subId = intent.subscriptionId as string;
      expect(intent).toMatchObject({
        keyId: ENV.RAZORPAY_PLATFORM_KEY_ID,
        amountMinor: TOTAL,
        currency: 'INR',
        billingInterval: 'monthly',
        isTrial: false,
      });
      expect(JSON.stringify(r.body)).not.toContain(
        ENV.RAZORPAY_PLATFORM_KEY_SECRET,
      );
      const rz = fake.subscriptions.get(subId)!;
      expect(rz.total_count).toBe(120);
      expect(fake.plans.get(rz.plan_id)!.item.amount).toBe(TOTAL);
      expect(
        Math.abs(
          (rz.start_at ?? 0) -
            Math.floor(before.current_period_end.getTime() / 1000),
        ),
      ).toBeLessThanOrEqual(1);
      // Asking again reuses the same Razorpay subscription and plan.
      const again = await alice
        .post('/billing/subscription', {
          planCode: 'growth',
          interval: 'monthly',
        })
        .expect(200);
      expect(again.body.data.subscriptionId).toBe(subId);
      expect(fake.subscriptions.size).toBe(1);
      expect(fake.plans.size).toBe(1);
      expect((await periodEnd()).current_period_end.getTime()).toBe(
        before.current_period_end.getTime(),
      );
      const view = (await alice.get('/billing/subscription').expect(200)).body
        .data;
      expect(view).toMatchObject({
        exists: true,
        status: 'created',
        totalMinor: TOTAL,
        taxRateBps: 1800,
        remainingCount: 120,
      });
      expect(JSON.stringify(view)).not.toContain(subId); // Razorpay's ids are not part of the Owner's view
    });

    it('confirming the authorization checks the signature and the owner, and grants nothing', async () => {
      const pay = 'pay_AUTH0001';
      await alice
        .post('/billing/subscription/verify', {
          razorpayPaymentId: pay,
          razorpaySubscriptionId: subId,
          razorpaySignature: 'f'.repeat(64),
        })
        .expect(400);
      // Another organization's Owner cannot confirm (or even see) this subscription, whatever signature they hold.
      await bob
        .post('/billing/subscription/verify', {
          razorpayPaymentId: pay,
          razorpaySubscriptionId: subId,
          razorpaySignature: checkoutSig(pay, subId),
        })
        .expect(404);
      await bob
        .post('/billing/subscription', {
          planCode: 'growth',
          interval: 'monthly',
        })
        .then((r) => expect([200, 409]).toContain(r.status));
      const before = await periodEnd();
      fake.subscriptions.get(subId)!.status = 'authenticated';
      const ok = await alice
        .post('/billing/subscription/verify', {
          razorpayPaymentId: pay,
          razorpaySubscriptionId: subId,
          razorpaySignature: checkoutSig(pay, subId),
        })
        .expect(200);
      expect(ok.body.data.status).toBe('authenticated');
      expect(
        (await alice.get('/billing/subscription').expect(200)).body.data.status,
      ).toBe('authenticated');
      expect((await periodEnd()).current_period_end.getTime()).toBe(
        before.current_period_end.getTime(),
      );
      expect(await paidPeriods()).toBe(0);
    });

    it('rejects an unsigned or wrongly signed webhook and ignores a subscription payment in the one-time-order handlers', async () => {
      const ev = subEvent('subscription.charged', subId, razorpayPays(subId));
      await webhook(ev, 'evt_bad_sig', 'not-the-secret-0123456789').expect(401);
      expect(await paidPeriods()).toBe(0);
      // payment.authorized / payment.captured of a subscription payment must never be captured or matched to an order.
      const p = razorpayPays(subId, TOTAL, 'authorized');
      const callsBefore = fake.calls.length;
      await webhook(
        {
          event: 'payment.authorized',
          created_at: epoch(),
          payload: { payment: { entity: p } },
        },
        'evt_pay_auth',
      ).expect(200);
      expect(
        fake.calls.slice(callsBefore).some((c) => c.path.includes('/capture')),
      ).toBe(false);
    });

    it('a verified charge books one paid invoice with the saved GST split and extends the period; redelivery changes nothing', async () => {
      const before = await periodEnd();
      const now = epoch();
      const rz = fake.subscriptions.get(subId)!;
      Object.assign(rz, {
        status: 'active',
        paid_count: 1,
        current_start: Math.floor(before.current_period_end.getTime() / 1000),
        current_end:
          Math.floor(before.current_period_end.getTime() / 1000) + 30 * DAY,
        charge_at: now + 60 * DAY,
      });
      const payment = razorpayPays(subId);
      const ev = subEvent('subscription.charged', subId, payment);
      await webhook(ev, 'evt_charge_1').expect(200);
      const dup = await webhook(ev, 'evt_charge_1').expect(200);
      expect(dup.body.data?.duplicate ?? dup.body.duplicate).toBe(true);
      await webhook(ev, 'evt_charge_1_again_new_id').expect(200); // same payment, a different event id
      expect(await paidPeriods()).toBe(1);
      const after = await periodEnd();
      expect(after.status).toBe('active');
      expect(after.current_period_end.getTime()).toBeGreaterThan(
        before.current_period_end.getTime() + 25 * DAY * 1000,
      );
      const inv = await owner<{
        subtotal_minor: number;
        tax_minor: number;
        total_minor: number;
      }>(
        `select i.subtotal_minor, i.tax_minor, i.total_minor from public.billing_invoices i
           join public.billing_payments p on p.invoice_id = i.id where p.razorpay_payment_id = $1`,
        [payment.id],
      );
      expect(inv).toEqual([
        { subtotal_minor: 99_900, tax_minor: 17_982, total_minor: TOTAL },
      ]);
      // The invoice and the payment show up in the Owner's history.
      const payments = (await alice.get('/billing/payments').expect(200)).body
        .data as { razorpayPaymentId: string }[];
      expect(payments.some((p) => p.razorpayPaymentId === payment.id)).toBe(
        true,
      );
    });

    it('a charge whose payment Razorpay does not show as captured fails the event so Razorpay delivers it again', async () => {
      const p = razorpayPays(subId, TOTAL, 'authorized');
      const res = await webhook(
        subEvent('subscription.charged', subId, p),
        'evt_not_captured',
      );
      expect(res.status).toBe(409);
      expect(await paidPeriods()).toBe(1);
    });

    it('a failed charge makes the plan past due, and giving up leaves a manual invoice with the usual due date', async () => {
      fake.subscriptions.get(subId)!.status = 'pending';
      await webhook(
        { ...subEvent('subscription.pending', subId), created_at: epoch(30) },
        'evt_pending',
      ).expect(200);
      expect((await periodEnd()).status).toBe('past_due');
      fake.subscriptions.get(subId)!.status = 'halted';
      await webhook(
        { ...subEvent('subscription.halted', subId), created_at: epoch(40) },
        'evt_halted',
      ).expect(200);
      const open = await owner(
        `select 1 from public.billing_invoices where tenant_id = $1 and status = 'open'`,
        [w.tenantA],
      );
      expect(open).toHaveLength(1);
      // A late "activated" that was sent BEFORE these must not undo them.
      fake.subscriptions.get(subId)!.status = 'active';
      await webhook(
        {
          ...subEvent('subscription.activated', subId),
          created_at: epoch(-500),
        },
        'evt_old_activated',
      ).expect(200);
      expect(
        (await alice.get('/billing/subscription').expect(200)).body.data.status,
      ).toBe('halted');
    });

    it('cancelling stops Razorpay at the end of the cycle, keeps access until the paid period ends, and can be asked twice', async () => {
      fake.subscriptions.get(subId)!.status = 'active';
      await webhook(
        { ...subEvent('subscription.activated', subId), created_at: epoch(60) },
        'evt_reactivated',
      ).expect(200);
      await bob.post('/billing/subscription/cancel').expect(409); // bob has no automatic renewal to cancel; he cannot touch alice's
      const r = await alice.post('/billing/subscription/cancel').expect(200);
      expect(r.body.data.cancelRequestedAt).toBeTruthy();
      expect(fake.subscriptions.get(subId)!.cancel_at_cycle_end).toBe(true);
      await alice.post('/billing/subscription/cancel').expect(200);
      expect((await periodEnd()).status).not.toBe('expired');
      expect(
        (
          await owner<{ cancel_at_period_end: boolean }>(
            `select cancel_at_period_end from public.tenant_subscriptions where tenant_id = $1`,
            [w.tenantA],
          )
        )[0].cancel_at_period_end,
      ).toBe(true);
    });

    it('the scheduled job re-checks stale subscriptions and still answers with the usual renewal numbers', async () => {
      await owner(
        `update public.billing_subscriptions set updated_at = now() - interval '2 days', next_charge_at = now() - interval '2 days' where status = 'active'`,
      );
      const res = await request(t.app.getHttpServer())
        .get('/api/v1/internal/jobs/billing')
        .set('Authorization', `Bearer ${ENV.CRON_SECRET}`)
        .expect(200);
      const body = (res.body.data ?? res.body) as Record<string, unknown>;
      expect(body).toHaveProperty('invoicesIssued');
      expect(typeof body.subscriptionsChecked).toBe('number');
    });

    describe('new customer sign-up', () => {
      const buyer = async () => {
        const id = await createUser(
          t.db,
          `sub-buyer${++n}@example.test`,
          `Buyer ${n}`,
        );
        return { id, client: await as(t, id) };
      };

      it('a paid plan with a trial returns a subscription to authorize, creates no store until Razorpay confirms, then opens a trialing store', async () => {
        const { client } = await buyer();
        const co = (
          await client
            .post('/signup/checkout', {
              planCode: 'trialpro',
              billingInterval: 'monthly',
            })
            .expect(200)
        ).body.data;
        expect(co.payment).toBeNull();
        expect(co.subscription).toMatchObject({
          isTrial: true,
          amountMinor: 58_882,
          currency: 'INR',
        });
        const sid = co.subscription.subscriptionId as string;
        const rz = fake.subscriptions.get(sid)!;
        expect((rz.start_at! - epoch()) / DAY).toBeGreaterThan(13.9);
        // The browser coming back is not enough: nothing is authorized yet.
        await client
          .post('/signup/store', { storeName: 'Too Early' })
          .expect(409);
        const pay = 'pay_SIGNUP01';
        const sig = checkoutSig(pay, sid);
        const waiting = (
          await client
            .post('/signup/verify-subscription', {
              razorpayPaymentId: pay,
              razorpaySubscriptionId: sid,
              razorpaySignature: sig,
            })
            .expect(200)
        ).body.data;
        expect(waiting.ready).toBe(false);
        await client
          .post('/signup/store', { storeName: 'Too Early' })
          .expect(409);
        // Someone else cannot confirm it.
        const other = await buyer();
        await other.client
          .post('/signup/verify-subscription', {
            razorpayPaymentId: pay,
            razorpaySubscriptionId: sid,
            razorpaySignature: sig,
          })
          .expect(404);
        // Razorpay shows the authorization (a trial: nothing is due yet) and the store step opens.
        rz.status = 'authenticated';
        const ready = (
          await client
            .post('/signup/verify-subscription', {
              razorpayPaymentId: pay,
              razorpaySubscriptionId: sid,
              razorpaySignature: sig,
            })
            .expect(200)
        ).body.data;
        expect(ready).toMatchObject({
          ready: true,
          subscriptionStatus: 'authenticated',
        });
        const store = (
          await client
            .post('/signup/store', { storeName: 'Trial Shop' })
            .expect(200)
        ).body.data;
        expect(store.created).toBe(true);
        const sub = await periodEnd(store.tenantId);
        expect(sub.status).toBe('trialing');
        expect(
          await owner(
            `select 1 from public.billing_invoices where tenant_id = $1`,
            [store.tenantId],
          ),
        ).toHaveLength(0);
        // Creating the store again returns the same one.
        expect(
          (
            await client
              .post('/signup/store', { storeName: 'Trial Shop' })
              .expect(200)
          ).body.data.created,
        ).toBe(false);
      });

      it("Razorpay's signed webhook alone opens the store when the browser never comes back", async () => {
        const { client } = await buyer();
        const co = (
          await client
            .post('/signup/checkout', {
              planCode: 'trialpro',
              billingInterval: 'yearly',
            })
            .expect(200)
        ).body.data;
        const sid = co.subscription.subscriptionId as string;
        fake.subscriptions.get(sid)!.status = 'authenticated';
        await webhook(
          subEvent('subscription.authenticated', sid),
          `evt_signup_${n}`,
        ).expect(200);
        expect(
          (await client.get('/signup/status').expect(200)).body.data.state,
        ).toBe('store_required');
      });
    });
  },
);
