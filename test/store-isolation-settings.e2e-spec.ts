import { createHmac } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { runWithStoreScope } from '../src/database/store-scope.js';
import { usePaymentsHttp } from './support/payments-http.js';
import { keyId, secretOf } from './support/payments-secrets.js';
import { registerShopper } from './support/shopper.js';

/**
 * Store isolation, uniqueness and settings: two stores of one organization are separate businesses. They may reuse the same product
 * slug or customer e-mail, count their orders from 1 each, keep their own payment settings and their own Razorpay account, and a
 * payment webhook is processed in the store whose secret signed it.
 */
describe('store isolation: uniqueness and settings (e2e)', () => {
  const h = usePaymentsHttp();
  let alice: Awaited<ReturnType<typeof h.client>>;
  let s1: string; // alpha-shop (oldest)
  let s2: string; // alpha-two
  const shopper: Record<string, string> = {};

  beforeAll(async () => {
    alice = await h.client(h.w.alice, h.w.tenantA);
  });

  /** The same sign-in, working in one store. */
  const inStore = (store: string) => ({
    get: (url: string) => alice.get(url).set('X-Store-Id', store),
    put: (url: string, body: object) =>
      alice.put(url, body).set('X-Store-Id', store),
    post: (url: string, body: object) =>
      alice.post(url, body).set('X-Store-Id', store),
  });
  const n = async (query: string, params: unknown[] = []) =>
    (await h.t.db.asOwner((pg) => pg.query<{ n: number }>(query, params)))
      .rows[0].n;
  const order = (slug: string, productSlug: string, key: string) =>
    request(h.t.app.getHttpServer())
      .post(`/api/v1/public/stores/${slug}/orders`)
      .set('X-Customer-Session', shopper[slug])
      .set('Idempotency-Key', key)
      .send({
        lines: [{ productSlug, quantity: 1 }],
        customer: {
          fullName: 'Asha Rao',
          email: 'asha@example.test',
          phone: '9876543210',
        },
        shippingAddress: {
          fullName: 'Asha Rao',
          phone: '9876543210',
          line1: '12 MG Road',
          city: 'Bengaluru',
          state: 'Karnataka',
          postalCode: '560001',
        },
        paymentMethod: 'cod',
      });

  describe('uniqueness is per store', () => {
    it('lets two stores use the same product, category and customer, and still refuses a duplicate inside one store', async () => {
      s1 = h.w.storeA;
      s2 = (
        await alice
          .post('/stores', { name: 'Alpha Two', slug: 'alpha-two' })
          .expect(201)
      ).body.data.id;
      for (const store of [s1, s2]) {
        const a = inStore(store);
        await a
          .post('/products', {
            name: 'Same Mug',
            slug: 'same-mug',
            price: '10',
            sku: 'MUG-1',
          })
          .expect(201);
        await a.post('/categories', { name: 'Mugs' }).expect(201);
        await a
          .post('/customers', {
            fullName: 'Same Person',
            email: 'same@example.test',
          })
          .expect(201);
      }
      const a = inStore(s1);
      const code = async (test: request.Test, status: number) =>
        (await test.expect(status)).body.error.code;
      // The product API makes a free slug for a taken one, so the rule itself is checked in the database: a store cannot hold two
      // products with one slug or SKU, while the other store keeps its own.
      const insertProduct = (store: string, slug: string, sku: string) =>
        h.t.db
          .asOwner((pg) =>
            pg.query(
              `insert into products (tenant_id, store_id, name, slug, sku) values ($1, $2, 'Dup', $3, $4)`,
              [h.w.tenantA, store, slug, sku],
            ),
          )
          .then(
            () => 'inserted',
            (e: Error) => e.message,
          );
      expect(await insertProduct(s1, 'same-mug', 'NEW-SKU')).toMatch(
        /products_tenant_id_slug_key/,
      );
      expect(await insertProduct(s1, 'new-slug', 'MUG-1')).toMatch(
        /products_tenant_id_sku_key/,
      );
      // categories also get a free slug from the API: the rule is the database's
      const dup = (store: string) =>
        h.t.db
          .asOwner((pg) =>
            pg.query(
              `insert into categories (tenant_id, store_id, name, slug) values ($1, $2, 'Dup', 'mugs')`,
              [h.w.tenantA, store],
            ),
          )
          .then(
            () => 'inserted',
            (e: Error) => e.message,
          );
      expect(await dup(s1)).toMatch(/categories_tenant_id_slug_key/);
      expect(
        await code(
          a.post('/customers', {
            fullName: 'Same Person',
            email: 'SAME@example.test',
          }),
          409,
        ),
      ).toBe('CUSTOMER_EMAIL_TAKEN');
      expect(
        await n(`select count(*)::int n from products where slug = 'same-mug'`),
      ).toBe(2);
    });

    it('numbers orders per store: the same order number can exist in two stores, never twice in one', async () => {
      const insert = (store: string, number: number) =>
        h.t.db
          .asOwner((pg) =>
            pg.query(
              `insert into orders (tenant_id, store_id, order_number, currency, subtotal_minor, total_minor) values ($1, $2, $3, 'INR', 100, 100)`,
              [h.w.tenantA, store, number],
            ),
          )
          .then(
            () => 'inserted',
            (e: Error) => e.message,
          );
      expect(await insert(s1, 7001)).toBe('inserted');
      expect(await insert(s2, 7001)).toBe('inserted'); // another store, same number
      expect(await insert(s1, 7001)).toMatch(
        /orders_tenant_id_order_number_key/,
      ); // same store, same number
    });
  });

  describe('settings are per store', () => {
    const cod = {
      enabled: true,
      minOrderMinor: 0,
      maxOrderMinor: null,
      feeMinor: 0,
    };

    it("keeps one store's cash-on-delivery settings out of the other", async () => {
      await inStore(s1).put('/payments/cod', cod).expect(200);
      expect(
        (await inStore(s1).get('/payments/cod').expect(200)).body.data.enabled,
      ).toBe(true);
      expect(
        (await inStore(s2).get('/payments/cod').expect(200)).body.data.enabled,
      ).toBe(false);
      await inStore(s2)
        .put('/payments/cod', { ...cod, feeMinor: 5000 })
        .expect(200);
      expect(
        (await inStore(s1).get('/payments/cod').expect(200)).body.data.feeMinor,
      ).toBe(0);
      expect(
        (await inStore(s2).get('/payments/cod').expect(200)).body.data.feeMinor,
      ).toBe(5000);
      expect(
        await n(
          `select count(*)::int n from tenant_cod_config where tenant_id = $1`,
          [h.w.tenantA],
        ),
      ).toBe(2);
    });

    it("books each store's orders in that store, numbered from 1 in each", async () => {
      await h.t.db.asOwner((pg) =>
        pg.query(
          `insert into products (tenant_id, store_id, name, slug, price_minor, quantity, status) values
             ($1, $2, 'Tea', 'tea', 10000, 9, 'active'), ($1, $3, 'Cake', 'cake', 20000, 9, 'active')`,
          [h.w.tenantA, s1, s2],
        ),
      );
      shopper['alpha-shop'] = await registerShopper(h.t.app, 'alpha-shop');
      shopper['alpha-two'] = await registerShopper(h.t.app, 'alpha-two');
      const first = await order('alpha-shop', 'tea', 'set-key-000001').expect(
        201,
      );
      const second = await order('alpha-two', 'cake', 'set-key-000002').expect(
        201,
      );
      expect(first.body.data.orderNumber).toBe(1);
      expect(second.body.data.orderNumber).toBe(1);
      const rows = await h.t.db.asOwner((pg) =>
        pg.query<{
          store_id: string;
          order_number: number;
          total_minor: number;
        }>(
          `select store_id, order_number, total_minor::int from orders where order_number = 1 order by total_minor`,
        ),
      );
      expect(rows.rows).toEqual([
        { store_id: s1, order_number: 1, total_minor: 10000 },
        { store_id: s2, order_number: 1, total_minor: 25000 }, // its own COD fee, not the other store's
      ]);
    });

    it('a store with cash on delivery switched off refuses it, whatever another store allows', async () => {
      await inStore(s2)
        .put('/payments/cod', { ...cod, enabled: false })
        .expect(200);
      const refused = await order('alpha-two', 'cake', 'set-key-000003');
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('COD_NOT_AVAILABLE');
      await order('alpha-shop', 'tea', 'set-key-000004').expect(201); // the first store still sells
    });
  });

  describe('each store has its own Razorpay account', () => {
    const secrets = {
      s1: 'whsec_store_one_aaaaaaaaaaaaaaaaaaaaaaaa',
      s2: 'whsec_store_two_bbbbbbbbbbbbbbbbbbbbbbbb',
    };
    const publicId = async () =>
      (
        await h.t.db.asOwner((pg) =>
          pg.query<{ public_id: string }>(
            `select public_id from tenants where id = $1`,
            [h.w.tenantA],
          ),
        )
      ).rows[0].public_id;
    const hook = (secret: string, eventId: string) => {
      const raw = Buffer.from(
        JSON.stringify({
          entity: 'event',
          event: 'payment.captured',
          payload: {
            payment: {
              entity: {
                id: 'pay_none',
                order_id: 'order_none',
                amount: 100,
                currency: 'INR',
              },
            },
          },
        }),
      );
      return {
        raw,
        eventId,
        signature: createHmac('sha256', secret).update(raw).digest('hex'),
      };
    };
    const send = async (signed: ReturnType<typeof hook>) =>
      request(h.t.app.getHttpServer())
        .post(`/api/v1/webhooks/razorpay/${await publicId()}`)
        .set('Content-Type', 'application/json')
        .set('X-Razorpay-Signature', signed.signature)
        .set('X-Razorpay-Event-Id', signed.eventId)
        .send(signed.raw.toString());
    const keys: Record<string, string> = {};

    it('saves keys and webhook secrets per store', async () => {
      keys.s1 = keyId();
      keys.s2 = keyId();
      await inStore(s1)
        .put('/payments/razorpay', {
          keyId: keys.s1,
          keySecret: secretOf(1),
          webhookSecret: secrets.s1,
        })
        .expect(200);
      await inStore(s2)
        .put('/payments/razorpay', {
          keyId: keys.s2,
          keySecret: secretOf(2),
          webhookSecret: secrets.s2,
        })
        .expect(200);
      const masked = async (store: string) =>
        (await inStore(store).get('/payments/razorpay').expect(200)).body.data
          .keyIdMasked as string;
      expect(await masked(s1)).not.toBe(await masked(s2));
      expect(await masked(s1)).toContain(keys.s1.slice(-4));
      expect(await masked(s2)).toContain(keys.s2.slice(-4));
      const rows = await h.t.db.asOwner((pg) =>
        pg.query<{ store_id: string }>(
          `select store_id from tenant_razorpay_config where tenant_id = $1`,
          [h.w.tenantA],
        ),
      );
      expect(rows.rows.map((r) => r.store_id).sort()).toEqual([s1, s2].sort());
    });

    it('processes a webhook in the store whose secret signed it, and in no other', async () => {
      expect((await send(hook(secrets.s1, 'evt_store_one_1'))).status).toBe(
        200,
      );
      expect((await send(hook(secrets.s2, 'evt_store_two_1'))).status).toBe(
        200,
      );
      const rows = await h.t.db.asOwner((pg) =>
        pg.query<{ event_id: string; store_id: string }>(
          `select event_id, store_id from payment_webhook_events where event_id like 'evt_store_%' order by event_id`,
        ),
      );
      expect(rows.rows).toEqual([
        { event_id: 'evt_store_one_1', store_id: s1 },
        { event_id: 'evt_store_two_1', store_id: s2 },
      ]);
    });

    it("refuses a signature that matches none of the organization's stores", async () => {
      expect(
        (
          await send(
            hook('whsec_nobody_cccccccccccccccccccccccccc', 'evt_store_none_1'),
          )
        ).status,
      ).toBe(401);
      expect(
        await n(
          `select count(*)::int n from payment_webhook_events where event_id = 'evt_store_none_1'`,
        ),
      ).toBe(0);
    });

    it("never lets the checkout role of one store read the other's keys", async () => {
      const { DatabaseService } =
        await import('../src/database/database.service.js');
      const { loadRazorpayAccount } =
        await import('../src/modules/payments/razorpay-credentials.js');
      const db = h.t.app.get(DatabaseService);
      const keyOf = (scope: string | { tenantId: string; storeId: string }) =>
        db
          .withCheckout(scope, (tx) => loadRazorpayAccount(tx, h.w.tenantA))
          .then((a) => a?.keyId ?? null);
      expect(await keyOf({ tenantId: h.w.tenantA, storeId: s1 })).toBe(keys.s1);
      expect(await keyOf({ tenantId: h.w.tenantA, storeId: s2 })).toBe(keys.s2);
      // a flow that pinned no store gets no credentials at all (the empty scope stops the test database naming a default one)
      expect(
        await runWithStoreScope({ tenantId: '' }, () => keyOf(h.w.tenantA)),
      ).toBeNull();
    });
  });
});
