# Free plan and plan purchase (Freemium)

A new customer enters the dashboard **without paying**, on the seeded `free` plan. The things that run a store stay locked until they buy a
plan. The lock is enforced by the API (a feature guard on every protected route), not by the screens.

## The model

Nothing new was invented for it. It is the existing plan, entitlement and billing model:

| Piece | What it is |
|---|---|
| `free` plan | A row in `plans` (price 0, restricted, public, sort order -1), seeded by migration `0091`. Platform Admins can edit it like any plan. |
| Feature keys | `catalog_management`, `order_management`, `storefront_design` (new), next to the nine that already existed. |
| Enforcement | `@RequireFeature('key')` (the existing `FeatureGuard` -> `EntitlementsService`). 403 `FEATURE_NOT_AVAILABLE`, or `SUBSCRIPTION_INACTIVE` when the subscription has lapsed. |
| Purchase | An invoice for the chosen plan, paid through the existing Razorpay pay and verify endpoints. |

### What each key gates

| Key | Dashboard areas (API controllers) |
|---|---|
| `catalog_management` | Products, categories, collections, inventory, reviews, recommendations; product, collection and category picture uploads |
| `order_management` | Orders, customers, shipments, shipping zones and methods, taxes, payment ledger, cash on delivery, the sales analytics overview |
| `storefront_design` | Applying and publishing a theme (browsing the theme store, previewing a theme and its presets stays free), the theme editor (templates, product settings, version history), studio, navigation |

Everything else keeps its own check: marketing (`discount_codes`, `marketing_campaigns`, `abandoned_cart_recovery`), `advanced_reports`,
`multiple_staff`, `shipping_integrations`, `online_payments`, and the integration providers.

### What the Free plan includes

Overview, **Stores** (limit 1), **Settings** (including the store logo upload), **Plan & billing**, and **Integrations** (the page; each
provider is locked by its own feature). Limits on the plan: 1 store, 0 staff, 0 products, 25 MB of storage.

The storefront that shoppers see, and the shopper checkout, are not behind these guards (they are public endpoints).

## Existing customers

Migration `0091` switches the three new keys **on for every existing plan** except Free, so nobody loses access when it is applied. The
unrestricted Legacy plan allows every feature by definition. **A plan an admin creates later must have the three keys ticked**
(Platform > Subscription Plans), or its customers will find the store features locked.

## Buying a plan

```
Free / trialing / expired subscription
  Owner picks a plan ........ POST /billing/plan-change {planCode, interval}   -> open invoice at the plan's price
  Owner pays ................ POST /billing/invoices/:id/pay                   -> Razorpay order (public key id only)
  Razorpay Checkout in the browser
  Server verifies ........... POST /billing/payments/verify  (or the Razorpay webhook)
                              signature, then a lookup at Razorpay, then billing_settle_invoice()
  billing_settle_invoice() .. puts the tenant on the plan, active, from now -> the guards open
```

* The browser never decides anything: the price comes from the plan, and the plan only applies after the server has verified the payment.
* A failed attempt is recorded and the invoice stays open; a closed checkout leaves the plan as it was and the invoice under "To pay".
* Choosing another plan voids the earlier unpaid choice. A payment that still arrives for a voided invoice is kept and flagged
  `refund_required`.
* An unpaid plan-purchase invoice never makes a subscription past due or expired; the renewal job voids it a day after it falls due.
* Who may buy (`GET /billing/plan-change`): Free, trialing or expired. A paid plan that is active, a past-due subscription and a cancelled
  one stay with the Platform Admin (`paid_plan_active`, `past_due`, `canceled`). The same rule is checked again when the payment settles, so
  a plan a Platform Admin set in between is never overridden.

## When a subscription expires

All the features above turn off together (`entitled` is false) and the API answers `SUBSCRIPTION_INACTIVE`. **Nothing is deleted**: products,
orders, customers, themes and history are all still there, and come back when the Owner buys a plan again. Settings, Plan & billing and
the rest of the always-open areas keep working so the Owner can renew.

## Files

* Backend: `src/database/migrations/0091_free_plan_and_plan_purchase.sql`, `src/common/constants/plan-catalog.ts`,
  `src/modules/billing/{billing.service,tenant-billing.controller,billing.dto}.ts`, `@RequireFeature` on the controllers listed above,
  `test/freemium.e2e-spec.ts`.
* Frontend: `lib/billing/{features,upgrade-copy}.ts` (what is locked, and what to say), `components/billing/upgrade-provider.tsx` (the one
  upgrade dialog), `components/dashboard/{sidebar-nav,getting-started}.tsx`, `components/billing/choose-plan.tsx`, the `FeatureGate` layouts
  of each locked route, `components/onboarding/store-step.tsx` (free signup).
