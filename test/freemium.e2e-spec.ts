import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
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

/**
 * Freemium: a customer enters the dashboard on the Free plan without paying, features the plan does not include stay locked in the
 * database-backed API (not just on screen), a plan bought from the dashboard unlocks them only after the payment is verified on the
 * server, and an expired subscription locks them again while the data stays.
 */
describe.skipIf(!migrationsAvailable)(
  'Freemium dashboard and plan purchase (e2e)',
  () => {
    let t: TestApp;
    let w: World;
    let fake: FakeRazorpay;
    let sup: Client;
    let n = 0;
    let seq = 0;

    const sign = (order: string, payment: string) =>
      createHmac('sha256', ENV.RAZORPAY_PLATFORM_KEY_SECRET)
        .update(`${order}|${payment}`)
        .digest('hex');

    const fakePayment = (
      orderId: string,
      over: Record<string, unknown> = {},
    ) => {
      const order = fake.orders.get(orderId)!;
      const id = `pay_FREE${String(++n).padStart(6, '0')}`;
      fake.payments.set(id, {
        id,
        order_id: orderId,
        amount: order.amount,
        currency: order.currency,
        status: 'captured',
        method: 'upi',
        ...over,
      } as never);
      return id;
    };

    const webhook = (event: Record<string, unknown>, id: string) => {
      const raw = JSON.stringify(event);
      const signature = createHmac(
        'sha256',
        ENV.RAZORPAY_PLATFORM_WEBHOOK_SECRET,
      )
        .update(raw)
        .digest('hex');
      return request(t.app.getHttpServer())
        .post('/api/v1/webhooks/billing/razorpay')
        .set('Content-Type', 'application/json')
        .set('X-Forwarded-For', `10.9.${Math.floor(++n / 250)}.${n % 250}`)
        .set('X-Razorpay-Signature', signature)
        .set('X-Razorpay-Event-Id', id)
        .send(raw);
    };

    const sql = <T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ) => t.db.asOwner(async (pg) => (await pg.query<T>(text, params)).rows);

    /** A new customer who signs up on the Free plan: no payment, then the store. */
    const newFreeStore = async (name = 'Free Shop') => {
      const id = await createUser(
        t.db,
        `free${++seq}@example.test`,
        `Free Owner ${seq}`,
      );
      const before = await as(t, id);
      const checkout = await before
        .post('/signup/checkout', {
          planCode: 'free',
          billingInterval: 'monthly',
        })
        .expect(200);
      const store = await before
        .post('/signup/store', { storeName: `${name} ${seq}` })
        .expect(200);
      return {
        id,
        checkout: checkout.body.data,
        tenantId: store.body.data.tenantId as string,
        // A client made after the organization exists, so its requests name the new store.
        client: await as(t, id, store.body.data.tenantId),
      };
    };

    const entitlements = async (c: Client) =>
      (await c.get('/entitlements').expect(200)).body.data as {
        planCode: string;
        isFree: boolean;
        entitled: boolean;
        subscriptionStatus: string;
        features: { key: string; enabled: boolean }[];
        limits: { key: string; hard: number | null }[];
      };
    const featureOn = (
      e: Awaited<ReturnType<typeof entitlements>>,
      key: string,
    ) => e.features.find((f) => f.key === key)?.enabled === true;

    /** Starts buying a plan and returns the invoice and the Razorpay order for it. */
    const startPurchase = async (
      c: Client,
      planCode = 'growth',
      interval = 'monthly',
    ) => {
      const invoice = (
        await c.post('/billing/plan-change', { planCode, interval }).expect(200)
      ).body.data as {
        id: string;
        number: string;
        totalMinor: number;
        status: string;
        planCode: string;
      };
      const intent = (
        await c.post(`/billing/invoices/${invoice.id}/pay`).expect(200)
      ).body.data as { orderId: string; amountMinor: number };
      return { invoice, orderId: intent.orderId };
    };
    const verify = (
      c: Client,
      orderId: string,
      paymentId: string,
      sig?: string,
    ) =>
      c.post('/billing/payments/verify', {
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        razorpaySignature: sig ?? sign(orderId, paymentId),
      });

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
      sup = await as(t, w.superAdmin);
      await sup
        .post('/platform/plans', {
          code: 'growth',
          name: 'Growth',
          monthlyPrice: '999',
          yearlyPrice: '9990',
          features: {
            catalog_management: true,
            order_management: true,
            storefront_design: true,
            discount_codes: true,
          },
        })
        .expect(201);
      // A paid plan that does NOT include the store features: paying for it must not open them.
      await sup
        .post('/platform/plans', {
          code: 'lite',
          name: 'Lite',
          monthlyPrice: '499',
          yearlyPrice: '4990',
          features: { discount_codes: true },
        })
        .expect(201);
      await sup
        .post('/platform/plans', {
          code: 'monthly-only',
          name: 'Monthly only',
          monthlyPrice: '299',
          yearlyPrice: '0',
          features: { catalog_management: true },
        })
        .expect(201);
    });

    afterAll(async () => {
      vi.restoreAllMocks();
      await t?.close();
      await t?.db.close();
    });

    describe('entering the dashboard without paying', () => {
      it('offers the Free plan to the public, with nothing paid in it', async () => {
        const plans = (
          await request(t.app.getHttpServer())
            .get('/api/v1/public/plans')
            .expect(200)
        ).body.data as {
          code: string;
          monthlyPriceMinor: number;
          features: { key: string }[];
        }[];
        const free = plans.find((p) => p.code === 'free')!;
        expect(free).toBeTruthy();
        expect(free.monthlyPriceMinor).toBe(0);
        expect(free.features).toEqual([]);
        expect(
          plans.find((p) => p.code === 'growth')!.features.map((f) => f.key),
        ).toEqual(
          expect.arrayContaining([
            'catalog_management',
            'order_management',
            'storefront_design',
          ]),
        );
      });

      it('creates the store with no payment, no Razorpay order and no invoice', async () => {
        const orders = fake.orders.size;
        const shop = await newFreeStore('Starter Shop');
        expect(shop.checkout).toMatchObject({
          state: 'store_required',
          planCode: 'free',
          totalMinor: 0,
        });
        expect(fake.orders.size).toBe(orders);
        const role = await sql<{ role: string }>(
          `select role from memberships where user_id = $1`,
          [shop.id],
        );
        expect(role[0]!.role).toBe('owner');
        const invoices = await sql(
          `select 1 from billing_invoices where tenant_id = $1`,
          [shop.tenantId],
        );
        expect(invoices).toHaveLength(0);
      });

      it('puts the customer on an active Free subscription that grants none of the store features', async () => {
        const { client } = await newFreeStore();
        const e = await entitlements(client);
        expect(e).toMatchObject({
          planCode: 'free',
          isFree: true,
          entitled: true,
          subscriptionStatus: 'active',
        });
        for (const key of [
          'catalog_management',
          'order_management',
          'storefront_design',
          'discount_codes',
          'advanced_reports',
          'online_payments',
        ])
          expect(featureOn(e, key), key).toBe(false);
        expect(e.limits.find((l) => l.key === 'stores')!.hard).toBe(1);
      });

      it('keeps Overview, Settings, Plan and billing, Stores and Integrations working', async () => {
        const { client } = await newFreeStore();
        await client.get('/store').expect(200);
        await client.get('/stores').expect(200);
        await client.get('/billing/overview').expect(200);
        await client.get('/billing/invoices').expect(200);
        await client.get('/integrations').expect(200);
        const state = (await client.get('/billing/plan-change').expect(200))
          .body.data;
        expect(state).toMatchObject({
          allowed: true,
          isFree: true,
          reason: null,
        });
      });

      it('allows one store on the Free plan and refuses a second', async () => {
        const { client } = await newFreeStore();
        const res = await client
          .post('/stores', { name: 'Second shop' })
          .expect(403);
        expect(res.body.error.code).toBe('PLAN_LIMIT_REACHED');
      });
    });

    describe('what stays locked on the Free plan (enforced by the API, not the screen)', () => {
      const LOCKED: [string, string][] = [
        ['/products', 'catalog_management'],
        ['/categories', 'catalog_management'],
        ['/collections', 'catalog_management'],
        ['/inventory', 'catalog_management'],
        ['/reviews', 'catalog_management'],
        ['/orders', 'order_management'],
        ['/customers', 'order_management'],
        ['/shipping/zones', 'order_management'],
        ['/tax/settings', 'order_management'],
        ['/payments/transactions', 'order_management'],
        ['/analytics', 'order_management'],
        ['/shipments', 'order_management'],
        ['/store/templates', 'storefront_design'],
        ['/store/theme/releases', 'storefront_design'],
        ['/store/product-presentations', 'storefront_design'],
        ['/marketing/discounts', 'discount_codes'],
      ];

      it.each(LOCKED)(
        'refuses %s (%s) with a 403 that names the feature',
        async (path, feature) => {
          const { client } = await newFreeStore();
          const res = await client.get(path);
          expect(res.status, JSON.stringify(res.body)).toBe(403);
          expect(res.body.error.code).toBe('FEATURE_NOT_AVAILABLE');
          expect(res.body.error.details).toMatchObject({ feature });
        },
      );

      it('lets the Free plan browse the theme store and the current theme, which are read only', async () => {
        const { client } = await newFreeStore();
        await client.get('/themes').expect(200);
        await client.get('/store/theme').expect(200);
      });

      it('refuses to create things as well as to list them', async () => {
        const { client } = await newFreeStore();
        for (const [path, body] of [
          ['/products', { name: 'Hat', price: '10' }],
          ['/categories', { name: 'Hats' }],
          ['/customers', { fullName: 'A B', email: 'ab@example.test' }],
          ['/store/theme', { themeSlug: 'plain' }],
          ['/store/theme/publish', {}],
        ] as const) {
          const res = await client.post(path, body).expect(403);
          expect(res.body.error.code, path).toBe('FEATURE_NOT_AVAILABLE');
        }
      });

      it('refuses product pictures but leaves the store logo upload to Settings', async () => {
        const { client } = await newFreeStore();
        const res = await client
          .post('/uploads/signed-urls', {
            scope: 'product',
            ownerId: '00000000-0000-4000-8000-000000000001',
            files: [{ type: 'image/webp', size: 1000 }],
          })
          .expect(403);
        expect(res.body.error.code).toBe('FEATURE_NOT_AVAILABLE');
        expect(res.body.error.details).toMatchObject({
          feature: 'catalog_management',
        });
      });

      it('does not open the store features for a paid plan that does not include them', async () => {
        const { client, tenantId } = await newFreeStore();
        const { invoice, orderId } = await startPurchase(client, 'lite');
        const paymentId = fakePayment(orderId);
        await verify(client, orderId, paymentId).expect(200);
        expect(invoice.planCode).toBe('lite');
        const e = await entitlements(client);
        expect(e).toMatchObject({
          planCode: 'lite',
          isFree: false,
          entitled: true,
        });
        expect(featureOn(e, 'discount_codes')).toBe(true);
        expect(featureOn(e, 'catalog_management')).toBe(false);
        await client.get('/products').expect(403);
        expect(tenantId).toBeTruthy();
      });

      it('leaves tenants on the unrestricted Legacy plan and their members fully working', async () => {
        const alice = await as(t, w.alice);
        for (const path of [
          '/products',
          '/categories',
          '/collections',
          '/orders',
          '/customers',
          '/store/templates',
          '/themes',
        ])
          await alice.get(path).expect(200);
        const e = await entitlements(alice);
        expect(e).toMatchObject({ isUnrestricted: true, isFree: false });
        const writer = await as(t, w.members.writer, w.tenantA);
        await writer.get('/products').expect(200);
      });
    });

    describe('buying a plan', () => {
      it('turns the choice into an invoice at the server price and changes nothing until it is paid and verified', async () => {
        const { client } = await newFreeStore();
        const { invoice, orderId } = await startPurchase(
          client,
          'growth',
          'monthly',
        );
        expect(invoice).toMatchObject({ status: 'open', planCode: 'growth' });
        expect(fake.orders.get(orderId)!.amount).toBe(invoice.totalMinor);
        // Still Free, still locked.
        expect((await entitlements(client)).planCode).toBe('free');
        await client.get('/products').expect(403);
        // The browser has no say in the price.
        await client
          .post('/billing/plan-change', {
            planCode: 'growth',
            interval: 'monthly',
            totalMinor: 1,
          })
          .expect(400);
      });

      it('does not unlock on the browser alone: a bad signature or an uncaptured payment changes nothing', async () => {
        const { client } = await newFreeStore();
        const { invoice, orderId } = await startPurchase(client);
        const paymentId = fakePayment(orderId);
        const bad = await verify(
          client,
          orderId,
          paymentId,
          'f'.repeat(64),
        ).expect(400);
        expect(bad.body.error.code).toBe('PAYMENT_SIGNATURE_INVALID');
        const failedAtRazorpay = fakePayment(orderId, { status: 'failed' });
        await verify(client, orderId, failedAtRazorpay).expect(409);
        expect((await entitlements(client)).planCode).toBe('free');
        await client.get('/products').expect(403);
        const stored = await sql<{ status: string }>(
          `select status from billing_invoices where id = $1`,
          [invoice.id],
        );
        expect(stored[0]!.status).toBe('open');
      });

      it('records a failed payment, stays locked, and unlocks on the retry that succeeds', async () => {
        const { client } = await newFreeStore();
        const { invoice, orderId } = await startPurchase(client);
        await webhook(
          {
            event: 'payment.failed',
            payload: {
              payment: {
                entity: {
                  id: 'pay_FREEFAILED1',
                  order_id: orderId,
                  amount: invoice.totalMinor,
                  currency: 'INR',
                  status: 'failed',
                  method: 'card',
                  error_code: 'BAD_REQUEST_ERROR',
                  error_description: 'Your card was declined',
                },
              },
            },
          },
          `evt-free-fail-${orderId}`,
        ).expect(200);
        await client.get('/products').expect(403);
        const failed = await sql<{
          status: string;
          failure_description: string;
        }>(
          `select status, failure_description from billing_payments where invoice_id = $1`,
          [invoice.id],
        );
        expect(failed[0]).toMatchObject({
          status: 'failed',
          failure_description: 'Your card was declined',
        });

        const paymentId = fakePayment(orderId);
        await verify(client, orderId, paymentId).expect(200);
        await client.get('/products').expect(200);
      });

      it('unlocks the store features after a verified payment, with the plan limits applied', async () => {
        const { client } = await newFreeStore();
        const { invoice, orderId } = await startPurchase(client);
        const paymentId = fakePayment(orderId);
        const res = await verify(client, orderId, paymentId).expect(200);
        expect(res.body.data).toMatchObject({ result: 'captured' });
        const settled = await sql<{ status: string }>(
          `select status from billing_invoices where id = $1`,
          [invoice.id],
        );
        expect(settled[0]!.status).toBe('paid');
        const e = await entitlements(client);
        expect(e).toMatchObject({
          planCode: 'growth',
          isFree: false,
          entitled: true,
          subscriptionStatus: 'active',
        });
        for (const key of [
          'catalog_management',
          'order_management',
          'storefront_design',
        ])
          expect(featureOn(e, key), key).toBe(true);
        for (const path of [
          '/products',
          '/orders',
          '/customers',
          '/store/templates',
          '/themes',
        ])
          await client.get(path).expect(200);
        await client
          .post('/products', { name: 'Linen Shirt', price: '999' })
          .expect(201);
        const sub = await sql<{ status: string; period_end: string | null }>(
          `select s.status, s.current_period_end as period_end from tenant_subscriptions s
             join billing_invoices i on i.tenant_id = s.tenant_id where i.id = $1`,
          [invoice.id],
        );
        expect(sub[0]!.status).toBe('active');
        expect(sub[0]!.period_end).not.toBeNull();
        // Confirming the same payment again changes nothing.
        await verify(client, orderId, paymentId).expect(200);
        expect((await entitlements(client)).planCode).toBe('growth');
      });

      it("also unlocks when Razorpay's own webhook reports the payment, without the browser", async () => {
        const { client } = await newFreeStore();
        const { invoice, orderId } = await startPurchase(client);
        const paymentId = fakePayment(orderId);
        await webhook(
          {
            event: 'payment.captured',
            payload: {
              payment: {
                entity: {
                  id: paymentId,
                  order_id: orderId,
                  amount: invoice.totalMinor,
                  currency: 'INR',
                  status: 'captured',
                  method: 'card',
                },
              },
            },
          },
          `evt-free-ok-${orderId}`,
        ).expect(200);
        expect((await entitlements(client)).planCode).toBe('growth');
        await client.get('/orders').expect(200);
      });

      it('keeps an abandoned checkout open without unlocking, reuses it, and replaces it when another plan is chosen', async () => {
        const { client } = await newFreeStore();
        const first = await startPurchase(client, 'growth', 'monthly');
        const again = (
          await client
            .post('/billing/plan-change', {
              planCode: 'growth',
              interval: 'monthly',
            })
            .expect(200)
        ).body.data;
        expect(again.id).toBe(first.invoice.id);
        const other = (
          await client
            .post('/billing/plan-change', {
              planCode: 'growth',
              interval: 'yearly',
            })
            .expect(200)
        ).body.data;
        expect(other.id).not.toBe(first.invoice.id);
        const rows = await sql<{ id: string; status: string }>(
          `select id, status from billing_invoices where id = any($1)`,
          [[first.invoice.id, other.id]],
        );
        expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
          [first.invoice.id]: 'void',
          [other.id]: 'open',
        });
        // Paying the replaced invoice later is kept for refund, never an unlock.
        const late = fakePayment(first.orderId);
        await verify(client, first.orderId, late).expect(200);
        const kept = await sql<{ refund_required: boolean }>(
          `select refund_required from billing_payments where invoice_id = $1`,
          [first.invoice.id],
        );
        expect(kept[0]!.refund_required).toBe(true);
        expect((await entitlements(client)).planCode).toBe('free');
        await client.get('/products').expect(403);
      });

      it('refuses what cannot be bought', async () => {
        const { client } = await newFreeStore();
        expect(
          (
            await client
              .post('/billing/plan-change', {
                planCode: 'free',
                interval: 'monthly',
              })
              .expect(400)
          ).body.error.code,
        ).toBe('PLAN_IS_FREE');
        expect(
          (
            await client
              .post('/billing/plan-change', {
                planCode: 'nope-plan',
                interval: 'monthly',
              })
              .expect(404)
          ).body.error.code,
        ).toBe('PLAN_NOT_FOUND');
        expect(
          (
            await client
              .post('/billing/plan-change', {
                planCode: 'legacy',
                interval: 'monthly',
              })
              .expect(404)
          ).body.error.code,
        ).toBe('PLAN_NOT_FOUND');
        expect(
          (
            await client
              .post('/billing/plan-change', {
                planCode: 'monthly-only',
                interval: 'yearly',
              })
              .expect(400)
          ).body.error.code,
        ).toBe('INTERVAL_UNAVAILABLE');
        await client
          .post('/billing/plan-change', {
            planCode: 'growth',
            interval: 'weekly',
          })
          .expect(400);
      });

      it('keeps paid-to-paid changes, cancelled and past-due subscriptions with StoreForge', async () => {
        const { client, tenantId } = await newFreeStore();
        const { orderId } = await startPurchase(client);
        await verify(client, orderId, fakePayment(orderId)).expect(200);
        const paid = await client
          .post('/billing/plan-change', {
            planCode: 'lite',
            interval: 'monthly',
          })
          .expect(409);
        expect(paid.body.error.code).toBe('PLAN_CHANGE_NOT_ALLOWED');
        expect(
          (await client.get('/billing/plan-change').expect(200)).body.data,
        ).toMatchObject({ allowed: false, reason: 'paid_plan_active' });

        await sql(
          `update tenant_subscriptions set status = 'canceled' where tenant_id = $1`,
          [tenantId],
        );
        expect(
          (await client.get('/billing/plan-change').expect(200)).body.data
            .reason,
        ).toBe('canceled');
        await client
          .post('/billing/plan-change', {
            planCode: 'growth',
            interval: 'monthly',
          })
          .expect(409);
        await sql(
          `update tenant_subscriptions set status = 'past_due' where tenant_id = $1`,
          [tenantId],
        );
        expect(
          (await client.get('/billing/plan-change').expect(200)).body.data
            .reason,
        ).toBe('past_due');
      });

      it('lets only the Owner buy', async () => {
        const writer = await as(t, w.members.writer, w.tenantA);
        await writer
          .post('/billing/plan-change', {
            planCode: 'growth',
            interval: 'monthly',
          })
          .expect(403);
        await writer.get('/billing/plan-change').expect(403);
      });

      it('does not apply a payment that arrives after a Platform Admin changed the plan, and flags it for refund', async () => {
        const { client, tenantId } = await newFreeStore();
        const { invoice, orderId } = await startPurchase(client);
        // The Platform Admin moves the tenant to a paid plan before the Owner's payment lands.
        await sql(
          `update tenant_subscriptions set plan_id = (select id from plans where code = 'lite') where tenant_id = $1`,
          [tenantId],
        );
        await verify(client, orderId, fakePayment(orderId)).expect(200);
        expect((await entitlements(client)).planCode).toBe('lite');
        const flagged = await sql<{ refund_required: boolean }>(
          `select refund_required from billing_payments where invoice_id = $1`,
          [invoice.id],
        );
        expect(flagged[0]!.refund_required).toBe(true);
      });
    });

    describe('expiry', () => {
      it('locks the subscription-protected features again but keeps all the data', async () => {
        const { client, tenantId } = await newFreeStore();
        const { orderId } = await startPurchase(client);
        await verify(client, orderId, fakePayment(orderId)).expect(200);
        const product = (
          await client
            .post('/products', { name: 'Keepsake', price: '50' })
            .expect(201)
        ).body.data;
        await client.get('/products').expect(200);

        await sql(
          `update tenant_subscriptions set status = 'expired' where tenant_id = $1`,
          [tenantId],
        );
        const e = await entitlements(client);
        expect(e).toMatchObject({
          entitled: false,
          subscriptionStatus: 'expired',
        });
        for (const path of [
          '/products',
          '/orders',
          '/customers',
          '/store/templates',
        ]) {
          const res = await client.get(path).expect(403);
          expect(res.body.error.code, path).toBe('SUBSCRIPTION_INACTIVE');
        }
        await client
          .post('/products', { name: 'More', price: '1' })
          .expect(403);
        // Nothing was deleted.
        const rows = await sql<{ n: string }>(
          `select count(*) n from products where tenant_id = $1 and id = $2`,
          [tenantId, product.id],
        );
        expect(Number(rows[0]!.n)).toBe(1);
        // The always-open areas still work, so the Owner can renew.
        await client.get('/store').expect(200);
        await client.get('/billing/overview').expect(200);
        expect(
          (await client.get('/billing/plan-change').expect(200)).body.data,
        ).toMatchObject({ allowed: true, status: 'expired' });
      });

      it('unlocks again, with the data intact, when the Owner buys a plan', async () => {
        const { client, tenantId } = await newFreeStore();
        const first = await startPurchase(client);
        await verify(client, first.orderId, fakePayment(first.orderId)).expect(
          200,
        );
        const product = (
          await client
            .post('/products', { name: 'Still here', price: '5' })
            .expect(201)
        ).body.data;
        await sql(
          `update tenant_subscriptions set status = 'expired' where tenant_id = $1`,
          [tenantId],
        );
        await client.get('/products').expect(403);

        const second = await startPurchase(client);
        await verify(
          client,
          second.orderId,
          fakePayment(second.orderId),
        ).expect(200);
        const list = (await client.get('/products').expect(200)).body.data as {
          id: string;
        }[];
        expect(list.map((p) => p.id)).toContain(product.id);
        expect((await entitlements(client)).subscriptionStatus).toBe('active');
      });
    });

    describe('the renewal job', () => {
      it('never makes a Free plan past due or expired because of an unpaid plan purchase, and voids stale ones', async () => {
        const { client, tenantId } = await newFreeStore();
        const { invoice } = await startPurchase(client);
        const age = async (interval: string) => {
          // due_at is part of an invoice's immutable record; the test moves it the way a long wait would.
          await sql(
            `alter table billing_invoices disable trigger billing_invoices_guard`,
          );
          await sql(
            `update billing_invoices set due_at = now() - $2::interval where id = $1`,
            [invoice.id, interval],
          );
          await sql(
            `alter table billing_invoices enable trigger billing_invoices_guard`,
          );
        };
        const run = () => sup.post('/platform/billing/run').expect(200);

        await age('40 days');
        await run();
        const mid = await sql<{ status: string; sub: string }>(
          `select i.status, s.status as sub from billing_invoices i join tenant_subscriptions s on s.tenant_id = i.tenant_id where i.id = $1`,
          [invoice.id],
        );
        // 40 days past due is long past the grace period, and the Free subscription is untouched. The stale purchase is voided.
        expect(mid[0]).toMatchObject({ sub: 'active', status: 'void' });
        const reason = await sql<{ void_reason: string }>(
          `select void_reason from billing_invoices where id = $1`,
          [invoice.id],
        );
        expect(reason[0]!.void_reason).toBe('Purchase not completed');
        expect((await entitlements(client)).subscriptionStatus).toBe('active');
        expect(tenantId).toBeTruthy();
      });

      it('does not call an unpaid plan purchase overdue in the billing overview', async () => {
        const { client } = await newFreeStore();
        const { invoice } = await startPurchase(client);
        await sql(
          `alter table billing_invoices disable trigger billing_invoices_guard`,
        );
        await sql(
          `update billing_invoices set due_at = now() - interval '2 hours' where id = $1`,
          [invoice.id],
        );
        await sql(
          `alter table billing_invoices enable trigger billing_invoices_guard`,
        );
        const overview = (await client.get('/billing/overview').expect(200))
          .body.data;
        expect(overview).toMatchObject({
          openInvoices: 1,
          overdue: false,
          overdueAmountMinor: 0,
        });
      });
    });

    describe('existing customers', () => {
      it('gives every plan that existed before the new keys the three store features, so nobody loses access', async () => {
        await sql(
          `insert into plans (code, name, status, is_default, is_unrestricted, sort_order, monthly_price_minor, yearly_price_minor)
           values ('old-plan', 'Old plan', 'active', false, false, 5, 100000, 1000000)`,
        );
        await sql(
          `insert into plan_features (plan_id, feature_key, enabled)
           select id, 'discount_codes', true from plans where code = 'old-plan'`,
        );
        const migration = readFileSync(
          'src/database/migrations/0091_free_plan_and_plan_purchase.sql',
          'utf8',
        );
        const start = migration.indexOf('INSERT INTO public.plan_features');
        const backfill = migration.slice(
          start,
          migration.indexOf('-->', start),
        );
        await sql(backfill);
        const keys = await sql<{ feature_key: string; enabled: boolean }>(
          `select feature_key, enabled from plan_features where plan_id = (select id from plans where code = 'old-plan') order by 1`,
        );
        expect(keys).toEqual([
          { feature_key: 'catalog_management', enabled: true },
          { feature_key: 'discount_codes', enabled: true },
          { feature_key: 'order_management', enabled: true },
          { feature_key: 'storefront_design', enabled: true },
        ]);
        const freeKeys = await sql(
          `select 1 from plan_features where plan_id = (select id from plans where code = 'free')`,
        );
        expect(freeKeys).toHaveLength(0);
      });

      it('keeps a paid subscription active and its plan unchanged through everything above', async () => {
        const sub = await sql<{ status: string; plan: string }>(
          `select s.status, p.code as plan from tenant_subscriptions s join plans p on p.id = s.plan_id where s.tenant_id = $1`,
          [w.tenantA],
        );
        expect(sub[0]).toMatchObject({ status: 'active', plan: 'legacy' });
      });
    });

    describe('isolation', () => {
      it("keeps one organization's purchase, invoice and unlock away from every other", async () => {
        const a = await newFreeStore('Alpha');
        const b = await newFreeStore('Beta');
        const { invoice, orderId } = await startPurchase(a.client);
        // B cannot pay, read or confirm A's invoice.
        await b.client.post(`/billing/invoices/${invoice.id}/pay`).expect(404);
        await b.client.get(`/billing/invoices/${invoice.id}`).expect(404);
        await verify(b.client, orderId, fakePayment(orderId)).expect(404);
        // A's purchase does not unlock B.
        await verify(a.client, orderId, fakePayment(orderId)).expect(200);
        expect((await entitlements(a.client)).planCode).toBe('growth');
        expect((await entitlements(b.client)).planCode).toBe('free');
        await a.client.get('/products').expect(200);
        await b.client.get('/products').expect(403);
        const mine = (await b.client.get('/billing/invoices').expect(200)).body
          .data as unknown[];
        expect(mine).toHaveLength(0);
      });

      it('keeps products and customers of two stores of a paid tenant apart as before', async () => {
        const alice = await as(t, w.alice);
        const s2 = (
          await alice.post('/stores', { name: 'Alpha Two' }).expect(201)
        ).body.data.id as string;
        const two = await as(t, w.alice, undefined, { store: s2 });
        await two
          .post('/products', { name: 'Only in two', price: '10' })
          .expect(201);
        const one = (await alice.get('/products').expect(200)).body.data as {
          name: string;
        }[];
        expect(one.map((p) => p.name)).not.toContain('Only in two');
      });

      it('answers 401 without a session', async () => {
        const anon = request(t.app.getHttpServer());
        await anon.get('/api/v1/billing/plan-change').expect(401);
        await anon
          .post('/api/v1/billing/plan-change')
          .send({ planCode: 'growth', interval: 'monthly' })
          .expect(401);
        await anon.get('/api/v1/entitlements').expect(401);
      });
    });
  },
);
