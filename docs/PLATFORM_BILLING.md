# Platform billing (StoreForge billing its tenants)

How an organization pays StoreForge for its plan. This is separate from the payments in `docs/COMMERCE_OPERATIONS.md`, where shoppers
pay a **tenant** through the tenant's own Razorpay account.

## What exists, what does not

| Capability | Status |
|---|---|
| Per-period invoices with gapless numbers, tax, seller details and a PDF | Built (migration 0064) |
| Online payment of an invoice through **StoreForge's own** Razorpay account | Built, needs the three `RAZORPAY_PLATFORM_*` variables |
| Server-side verification (checkout signature, then a lookup at Razorpay), idempotent settlement | Built |
| Webhooks with signature check and de-duplication by event id | Built |
| Refunds (full or partial), idempotent, with recovery after a lost response | Built |
| Offline payments (bank transfer, cheque) recorded by a Billing Admin | Built |
| Renewal invoices, overdue tracking, past due and expiry | Built (scheduler and manual run) |
| **Automatic recurring charges (Razorpay Subscriptions)** | **Built (migration 0093). Verified with simulated Razorpay events; still needs a pass in Razorpay Test Mode** |

## Automatic renewal (Razorpay Subscriptions)

The customer authorizes recurring payments once in Razorpay Checkout; Razorpay then charges every period. Manual invoice renewal stays as
the fallback and for every organization that has not opted in. **Nobody is moved to automatic renewal without clicking it.**

**Tables** (migration `0093`): `billing_razorpay_plans` (one Razorpay plan per StoreForge plan, interval and GST-inclusive amount: a Razorpay
plan cannot be edited, so a price or tax change creates a new one and old subscriptions keep theirs), `billing_subscriptions` (one row per
subscription; it exists before the tenant does, so sign-up can use it) and `billing_subscription_charges` (every captured charge, once, by
Razorpay payment id). Existing invoices, payments and subscriptions are untouched; `billing_payments` gains `razorpay_subscription_id`.

**Money rules, all in SQL** (`billing_subscription_*`, same style as the rest of billing):

- **Price.** Razorpay charges one fixed amount, so the amount is the plan price **plus GST at today's rate**. The rate is saved on the
  subscription; every invoice it produces splits the amount into subtotal and tax with that saved rate, whatever the rate becomes later.
- **Authorization grants nothing.** Creating a subscription and the customer's authorization never extend a period. Only a verified
  `subscription.charged` does: the webhook asks Razorpay for the payment itself, checks it is captured and equals the subscription amount,
  then `billing_subscription_book_charge` creates one paid invoice and payment and extends the period, once.
- **Idempotent and order-safe.** A charge is recorded once by its Razorpay payment id, whatever event id or order it arrives in. The status
  follows the newest event only (an older one never moves it back) and a finished subscription never restarts.
- **No double charge when switching.** An organization that already paid until a date gets `start_at` = the end of that period, so the first
  automatic charge is exactly when the manual renewal would have been due. An open manual invoice for a period an automatic charge covers is
  voided; a second payment for an already-paid period is flagged `refund_required`.
- **Failure.** `pending` (Razorpay retries on T+1, T+2, T+3) puts the plan `past_due`; the plan stays usable. `halted` issues a manual
  invoice so the usual due date and grace period run. If the customer fixes the card at Razorpay, the next charge settles it.
- **Cancel.** Razorpay is cancelled first (at the end of the cycle when it is running), then `cancel_at_period_end` is set. The renewal job
  now ends access (`expired`, which can be bought again) when the paid period ends. This end step applies only to organizations that cancelled
  through this flow, so older rows behave as before.
- **Cycles.** `total_count` is 120 monthly and 10 yearly. When 6 monthly (or 1 yearly) payments are left the dashboard offers to authorize
  again; the new subscription is scheduled after the last cycle of the old one so nothing is charged twice.
- **Safety net.** `/internal/jobs/billing` also re-checks subscriptions whose last news is old (a missed webhook) and records Razorpay's answer.
  This corrects status; it does not invent a missed charge (see limitations).

**API** (Owner only, `billing:manage`): `GET /billing/subscription`, `POST /billing/subscription` (`{planCode, interval}`),
`POST /billing/subscription/verify`, `POST /billing/subscription/cancel`; sign-up: `POST /signup/checkout` now returns `subscription`, plus
`POST /signup/verify-subscription`. The browser only ever receives the subscription id and the public key id.

### Limitations

- A charge whose webhook is never delivered is not recorded by the safety net (it only syncs status). Razorpay retries webhooks for 24 hours;
  after that, resend the event from Razorpay's dashboard (**Webhooks > the event > Resend**). Recording is idempotent.
- Test Mode cannot move time: real renewals and the four-failure halt can only be triggered by hand with "Charge this now" in the Razorpay
  dashboard, and test card tokens last 3 days. Until that is done, renewal behaviour is verified only against simulated events.
- A subscription whose `start_at` is months away (a reauthorization 6 months ahead) depends on the customer's mandate staying valid that long.
- Plan changes while a subscription is live (upgrade or downgrade with proration) are not modelled: switching plan means a new authorization.
- Repeat free trials per person are not limited.

## Money flow

```
renewal job / admin ──> invoice (open) ──> Owner: POST /billing/invoices/:id/pay ──> Razorpay order
                                                                                       │
        Razorpay Checkout in the browser <─────────────── order id + PUBLIC key id ────┘
                  │ result (order, payment, signature)
                  v
   POST /billing/payments/verify ── 1. signature  2. ask Razorpay for the payment  3. billing_apply_payment()
   Razorpay webhook (payment.captured) ───────────────────────────────────────────> billing_apply_payment()
                                                                                       │
                       invoice paid ◄── billing_settle_invoice() ──► subscription active, period extended
```

Both paths end in the same idempotent SQL function. A payment is applied **once**: the order id and the payment id are unique, a repeat
is answered `duplicate`, and an amount or currency that differs from the invoice is refused (`PAYMENT_AMOUNT_MISMATCH`).

* A payment that arrives for an invoice that is already paid or void is **kept** and flagged `refundRequired`; it appears under
  `GET /platform/billing/payments?refundRequired=true` for a Billing Admin to refund.
* A failed attempt is recorded; a later successful attempt on the same Razorpay order replaces it.

## Where the rules live

SQL functions (`SECURITY DEFINER`, pinned `search_path`), because the webhook and the scheduler have no signed-in user:

| Function | Who may call it |
|---|---|
| `billing_apply_payment`, `billing_apply_refund_event`, `billing_log_webhook`, `billing_finish_webhook`, `billing_run_scheduled` | The application only. Refused over PostgREST (`session_user = 'authenticator'`). The payment function also lets a signed-in **Owner of that tenant** call it; the webhook functions refuse any signed-in user. |
| `billing_prepare_payment`, `billing_attach_order` | The Owner of the invoice's tenant. |
| `platform_issue_invoice`, `platform_void_invoice`, `platform_record_manual_payment`, `platform_refund_begin`, `platform_refund_finish`, `platform_run_billing` | Platform Admins (the API further limits them by role: `billing:manage`). |
| `billing_settle_invoice`, `billing_issue_invoice_internal`, `billing_process_renewals`, `billing_next_invoice_number`, `billing_refund_processed` | Nobody (internal). |

Invoices cannot be edited or deleted, even by the database owner (trigger): only `status`, `paid_at`, `voided_at` and `void_reason` change,
and `paid` / `void` are final. They carry no foreign key to the tenant and copy the tenant name, so they survive tenant deletion.

## Security

* The Razorpay Key Secret and webhook secret exist only in the server environment. No route returns them; the browser receives the public Key
  Id and an order id.
* A checkout result is never trusted: the signature is verified, then the payment is fetched from Razorpay and must be captured, for this
  order, in this amount.
* Webhook signatures are checked against the exact bytes received before the body is parsed.
* No card data is stored or received. Payment rows hold Razorpay ids, the payment method name and failure codes only.
* A tenant Owner reads only its own invoices, payments and refunds (row level security) and nothing else; team members cannot.
* Refunds are keyed by a `requestId`; after an unclear failure the refund is looked up at Razorpay by its receipt before anything is sent again.

## Renewals

`GET /api/v1/internal/jobs/billing` (header `Authorization: Bearer <CRON_SECRET>`) or `POST /platform/billing/run` does, in order:

1. Issues the invoice for every active or trialing subscription on a paid plan whose period ends within `renewal_notice_days` (once per
   period; a period is never invoiced twice).
2. Moves active subscriptions with an open invoice past its due date to `past_due` (access continues).
3. Expires past due (or trialing) subscriptions whose invoice is unpaid for more than `grace_days`. An expired subscription grants no
   features and refuses new products, staff and uploads (the entitlement service treats `expired` as not entitled).

Schedule the job daily. The first period of a newly assigned paid plan is **not** invoiced automatically: use
`POST /platform/organizations/:id/billing/invoices` with `period: "current"`.

## Not covered

* Credit notes, proration on mid-period plan changes, and sending invoices by email (no email provider is configured).
* Tax beyond a single configurable rate added to the plan price (set `tax_rate_bps`; GST place-of-supply rules are not modelled).
