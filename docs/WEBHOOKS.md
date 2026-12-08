# Webhooks setup

StoreForge receives three kinds of webhooks. `API_HOST` below is the public https address of the deployed API **including its prefix**, which is `/api/v1` unless `API_PREFIX` is changed.
For example `https://your-api.vercel.app/api/v1`. It is the same value the dashboard uses as `API_BASE_URL`. The Payments page shows only the
ending (`/webhooks/razorpay/<id>`), so put `API_HOST` in front of it.

| Webhook | Who sets it up | Address |
|---|---|---|
| Store payments (Razorpay) | Each store owner, in their own Razorpay account | `API_HOST/webhooks/razorpay/<tenantPublicId>` |
| Platform billing (Razorpay) | The platform team, once | `API_HOST/webhooks/billing/razorpay` |
| Courier tracking (optional) | The store, if the courier can push updates | `API_HOST/webhooks/carriers/<providerCode>` |

Every address is public, so security is the signature check, not the address. Each event is stored once and handled once: a redelivery
answers 200 and does nothing.

## 1. Each store: customer payments

Each store collects payments in its own Razorpay account and signs with its own secret.

1. In the dashboard open **Payments** and enter the Razorpay **Key ID**, **Key Secret** and a **Webhook Secret**. The secret is any 8 to
   128 visible characters with no spaces. You choose it, and the same value goes into Razorpay.
2. Copy the webhook address shown on the Payments page. It is `API_HOST/webhooks/razorpay/<tenantPublicId>` (the store's public id is
   part of the path).
3. In that store's Razorpay dashboard open **Settings > Webhooks > Add new webhook**. Paste the address and the same secret.
4. Turn on these events: `payment.captured`, `order.paid`, `payment.authorized`, `payment.failed`, `refund.created`, `refund.processed`,
   `refund.failed`.

A request with a missing or wrong `X-Razorpay-Signature` gets 401.

## 2. The platform: plan purchases

StoreForge's own Razorpay account collects plan payments from stores (including the upgrade from the free plan). Set it up once.

1. Set these on the API server:

   | Variable | Rule |
   |---|---|
   | `RAZORPAY_PLATFORM_KEY_ID` | `rzp_live_...` or `rzp_test_...` |
   | `RAZORPAY_PLATFORM_KEY_SECRET` | at least 16 characters |
   | `RAZORPAY_PLATFORM_WEBHOOK_SECRET` | at least 16 characters |

2. In the platform's Razorpay dashboard open **Settings > Webhooks > Add new webhook**.
   - URL: `API_HOST/webhooks/billing/razorpay`
   - Secret: the same value as `RAZORPAY_PLATFORM_WEBHOOK_SECRET`
   - Events: `payment.captured`, `order.paid`, `payment.authorized`, `payment.failed`, `refund.created`, `refund.processed`, `refund.failed`,
     **and, for automatic renewal:** `subscription.authenticated`, `subscription.activated`, `subscription.charged`, `subscription.pending`,
     `subscription.halted`, `subscription.cancelled`, `subscription.completed`, `subscription.updated`
3. Restart the API.

The `subscription.*` events carry the subscription (and, for `subscription.charged`, the payment). StoreForge never trusts the body for money:
for a charge it asks Razorpay for the payment itself and checks it is captured and equals the subscription amount. A payment that belongs to a
subscription (it has an `invoice_id`) is ignored by the one-time-order events above, so it is never captured or matched to an order twice. An
event whose subscription is not StoreForge's own is acknowledged and ignored. If processing fails the answer is 500 and Razorpay delivers the
event again; if a charge's payment is not captured yet it also answers 500 so the event comes back.

Razorpay account setup for automatic renewal: enable **Subscriptions** on the account (Test Mode works without activation), and turn on the
payment methods you want customers to use for mandates (cards, UPI AutoPay, eMandate). StoreForge creates its own Razorpay Plans through the
API the first time a plan and amount are used: **do not create plans by hand and do not edit them**.

Without these variables the app still starts, but paying for a plan answers 503 `BILLING_PAYMENTS_UNAVAILABLE`, so a store on the free plan
cannot upgrade. See `PLATFORM_BILLING.md`.

## 3. Courier tracking (optional)

Give the courier `API_HOST/webhooks/carriers/<providerCode>` (for example `delhivery`). An unknown code answers 404. The body is only
used to find which parcels it mentions; the API then asks the courier directly with the store's saved credentials. See
`SHIPPING_INTEGRATIONS.md`.

## Scheduled jobs (the safety net for a missed webhook)

Call these from a scheduler with the header `Authorization: Bearer <CRON_SECRET>`. Without `CRON_SECRET` set they answer `JOBS_DISABLED`.

| Route | What it does |
|---|---|
| `GET /internal/jobs/reconcile-payments` | Checks store payments that never got their webhook |
| `GET /internal/jobs/billing` | Plan renewals and billing checks |
| `GET /internal/jobs/sync-shipments` | Refreshes courier tracking |

## Testing on a laptop

Razorpay cannot reach `localhost`. Start a tunnel (for example `ngrok http 3000`) and use its https address plus `/api/v1` as `API_HOST`.
