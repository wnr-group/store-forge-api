# Multi-store management

An organization (tenant) can run several stores. This document says what is shared, what belongs to one store, how the plan limit
works, and how a custom domain really goes live. The frontend repo has a short companion, `docs/multi-store.md`.

> **Status: full store isolation is built (phases 1-5, migrations `0082`-`0086`) and tested, and NOT yet applied to the live database.** The section "What is shared and what belongs to a store" below describes the first design
> (a catalog shared by all stores of a tenant). It is being replaced, in phases, by **every store being an independent business unit**:
> products, categories, inventory, customers, orders, payments, discounts, shipping, tax and marketing belong to ONE store, and only
> billing, the subscription, the team and the stores themselves stay tenant-wide. See "Store isolation: phases" at the end of this file
> for what is done. The shared-catalog behaviour described in that section is the OLD design and no longer what the code does once these migrations are applied; the table at the end is the current one.

## Vocabulary

| Term | Meaning |
|---|---|
| **Tenant** (organization) | The business account. It owns the subscription, the team and all its stores. Table `tenants`. |
| **Tenant Owner** | The member with role `owner` (one per tenant). Creates, archives and restores stores; manages billing and the team. |
| **Store** | One storefront of a tenant: its own address (`slug`), currency, timezone, theme, pages and domains. Table `stores`. |

Both onboarding flows are unchanged and still create exactly one tenant, one Owner membership, one subscription and one store through
the same SQL routine (`provision_tenant_internal`): the Platform Admin flow and the self-service sign-up (pay, then name the store).
Additional stores are created later by the Owner with `POST /stores`.

## What is shared and what belongs to a store (OLD DESIGN, replaced by full store isolation: see the phases at the end)

| Shared by every store of the organization (tenant level) | Belongs to one store |
|---|---|
| Products, variants, product images, categories, collections | Themes, templates, drafts and published designs, theme presets |
| Inventory | Pages, navigation, reviews, recommendations, studio media and reusable sections |
| Orders, customers, shipping, taxes, discounts | Domains (`store_domains`) and the generated address |
| Team members, payment/shipping integrations | Name, address (slug), description, contact details, currency, timezone |
| The subscription and its limits | The `archived` state |

This is a deliberate decision (the catalog is **not** copied per store, and no commerce table has a `store_id`). Consequences:

* **Currency.** Prices are stored in the minor units of the store currency, and products/orders are shared, so once the organization
  has any product or order every store must use the same currency (`CURRENCY_LOCKED`). Before that, each store may choose its own.
* **Tenant-wide defaults.** Where the code needs a currency or timezone for shared data (product pricing, reports, abandoned carts)
  it uses the **primary store**: the oldest store that is not archived.
* **Authorization is by tenant membership, not by store.** Every active member sees every store of the organization; what they may do
  comes from their role and permissions. A store id or hostname is never an authorization.

If separate catalogs or per-store orders are needed later, that is a separate project: add `store_id` to the commerce tables with a
backfill to the oldest store, composite foreign keys and RLS changes.

### Which store does a request act on?

Store-specific endpoints (`/store`, themes, templates, pages, reviews, studio, ...) act on:

1. the store named by the optional **`X-Store-Id`** header, looked up **inside the caller's organization** and never archived. An id that
   is malformed, foreign, unknown or archived is `404 STORE_NOT_FOUND`. It is **never** replaced by another store;
2. otherwise the primary store (the previous behaviour, so existing clients keep working).

`GET /stores/by-slug/:slug` lets a dashboard opened on a store's own host find that store (any store of the organization, not only the
oldest). The frontend remembers it for the request and sends `X-Store-Id` on every API call, so a store's dashboard edits that store.
Code that needs the store calls `getStoreInTx(tx, ctx)` / `requireStore(tx, ctx)`; `getPrimaryStoreInTx` is only for tenant-wide defaults.

## Subscription store limits

* Subscriptions belong to the **tenant** (`tenant_subscriptions`, one per tenant), not to a store.
* Plan numbers already live in data (`plan_limits`, `tenant_limit_overrides`). Nothing in the catalog limited stores, so one key was
  added: **`stores`** in `LIMIT_KEYS` (enforced, count). **A plan without a `stores` row is unlimited**, so no existing plan changes
  behaviour until a Platform Admin sets a number in the plan editor or as a tenant override.
* **Archived stores do not count**, and restoring one counts it again. Reason: the plan sells active storefronts; archiving is
  reversible and keeps the data, and charging for a store that is not served would push owners to delete data instead.
* Enforced in the backend, inside the creating transaction, under the existing per-tenant advisory lock (`EntitlementsService.assertWithinLimit`),
  so parallel requests cannot exceed the limit and a direct API call cannot bypass the screen:
  * `POST /stores` -> `403 PLAN_LIMIT_REACHED` (`details: { limit: 'stores', used, hard }`), or `403 SUBSCRIPTION_INACTIVE`;
  * `POST /stores/:storeId/restore` -> the same check, before the store is brought back.
* `GET /stores/usage` returns the plan, `used`, `archived`, `max` (`null` = unlimited), `remaining`, `canCreate` and `limitReached`.
  The dashboard shows it on the Stores page and points the Owner to **Plan & billing**. There is no self-service plan change in the
  billing flow today, so the message otherwise says to ask StoreForge (the API message does).

## Archiving

`DELETE /stores/:storeId` **archives**; a store is never deleted through the API. The row, its themes, pages and domains stay. An
archived store: is `status = 'archived'` (so every public lookup, which requires `active`, stops serving its generated address **and**
its custom domains), is hidden from the default list, cannot be edited or have domains changed, and does not count toward the plan.
The last non-archived store cannot be archived (`409 LAST_STORE`), and a store suspended by a Platform Admin cannot be archived. It
keeps its address (slug), so it cannot be taken by someone else while archived. Only the Owner can archive and restore.

## Custom domains

`store_domains`: one row per `(store, domain)`. Domains are stored **normalized** (lower case, ASCII/punycode, no scheme, path, port or
trailing dot) and a domain can be **verified by one store only** (partial unique index on verified rows). An unverified claim is inert
(it serves nothing) and can never verify while another store owns the domain, so nobody can block a domain by claiming it first.
A store has at most one primary domain (partial unique index), and **only a verified domain can be primary** (check constraint).
The platform's own domain (`PLATFORM_ROOT_DOMAIN`), `lvh.me`, `localhost` and `vercel.app` cannot be added.

Two independent states are tracked, because verifying ownership does **not** put a domain on the internet:

| | Column | Values | Meaning |
|---|---|---|---|
| Ownership | `verification_status` | `pending`, `failed`, `verified` | The DNS TXT record was found. |
| Routing | `routing_status` | `pending`, `dns_detected`, `active` | DNS points at the host / HTTPS answers as StoreForge. Only checked once ownership is verified. |

1. **Add** (`POST /stores/:storeId/domains`): returns the records to create.
   * TXT `_storeforge-verify.<domain>` = `storeforge-verify=<token>` (the token is random, per domain, and never taken from a request).
2. **Check** (`POST .../verify`, throttled): reads the TXT record with DNS. If found, ownership becomes `verified`. Once verified it also
   checks routing: DNS resolves to the configured A record (`CUSTOM_DOMAIN_A_RECORD`) or CNAME (`CUSTOM_DOMAIN_CNAME`) -> `dns_detected`;
   an HTTPS request to `https://<domain>/.well-known/storeforge-domain` that returns `{"service":"storeforge"}` with a valid certificate ->
   `active`. The probe connects only to the public address DNS just returned, follows no redirects and reads at most 2 KB.
3. **Set primary** (`PATCH`): verified domains only; the previous primary is cleared.
4. **Remove** (`DELETE`).

### How a request is routed

`proxy.ts` in the frontend resolves the host:

* `<slug>-<publicId>.<root>`: the **generated address**, resolved by `GET /public/hosts/:subdomain`. It always works (the fallback).
* any other host that is not the root domain, a subdomain of it, `*.vercel.app` or `localhost`: a **custom domain**, resolved by
  `GET /public/domains/:domain`, which answers only for a **verified** domain of an **active** store of an **active** tenant. It rewrites to
  the same `/s/<slug>` storefront as the generated address, so both hosts show the same store and data, and nothing creates a tenant or a store.
* `/login` and `/dashboard` stay on the generated address (session cookies are per host); on a custom domain they redirect there.
* **Optional redirect** (`PATCH /stores/:id { redirectToPrimaryDomain: true }`): the generated address answers reads with a 308 to the
  primary domain, **only while** that domain is verified **and** `routing_status = 'active'`, so the store can never be redirected to a
  domain that is not serving. Writes, the dashboard, sign-in and the probe path are never redirected.

## Deployment checklist for a custom domain

The API and the database do **not** configure Vercel, DNS or SSL. For each customer domain:

1. **Vercel:** frontend project -> Settings -> Domains -> add `www.electronics.com` (and the apex if wanted). Vercel issues the SSL
   certificate automatically once DNS points at it. (Manual for now; the Vercel Domains API is deliberately not integrated.)
2. **Customer DNS:**
   * `www.electronics.com`: `CNAME` -> `cname.vercel-dns.com`
   * `electronics.com` (apex): `A` -> `76.76.21.21`
   * `_storeforge-verify.<domain>`: `TXT` -> `storeforge-verify=<token from the dashboard>`
   Use the values Vercel shows for the project if they differ, and set `CUSTOM_DOMAIN_A_RECORD` / `CUSTOM_DOMAIN_CNAME` to match.
3. In the dashboard open **Stores -> Domains**, choose **Check now** until ownership is *verified* and routing is *Live*, then make the
   domain primary and, if wanted, turn on the redirect.
4. Removing a domain: remove it from the dashboard, the Vercel project and the customer's DNS.

Local development: custom domains need a real public hostname. To try the flow locally add the TXT record on a domain you own and expose
the dev server, or set `routing_status` by SQL on a test database. `lvh.me` hosts are the generated addresses only.

## Environment variables

| Variable | Where | Default | Purpose |
|---|---|---|---|
| `PLATFORM_ROOT_DOMAIN` | API | none | Same as the frontend's `NEXT_PUBLIC_ROOT_DOMAIN`; customers cannot attach it or its subdomains. Set it in production. |
| `CUSTOM_DOMAIN_A_RECORD` | API | `76.76.21.21` | Expected apex A record (routing check and the instructions shown). |
| `CUSTOM_DOMAIN_CNAME` | API | `cname.vercel-dns.com` | Expected CNAME target. |
| `NEXT_PUBLIC_ROOT_DOMAIN` | Frontend | existing | Required for custom-domain routing: without it the deployment is single-host and no host is treated as a customer domain. |
| `NEXT_PUBLIC_APP_URL` | Frontend | existing | Its host is never treated as a customer domain. |

No new secret is needed.

## Migration

`0081_multi_store.sql` (see `src/database/migrations/README.md`): additive, safe on existing data, apply before deploying the API.
Existing tenants, stores, users and subscriptions are untouched; every existing store keeps `status` and gets
`redirect_to_primary_domain = false`.

## API summary

All under the API prefix (`/api/v1`), organization from the sign-in (`X-Organization-Id` only selects among the caller's memberships).

| Method | Path | Permission |
|---|---|---|
| GET | `/stores` (`page, limit, search, status=active\|archived\|all, sortBy, sortOrder`) | any member |
| GET | `/stores/usage`, `/stores/slug-availability?slug=`, `/stores/by-slug/:slug`, `/stores/:storeId` | any member |
| POST | `/stores` | `store:manage` + Owner |
| PATCH | `/stores/:storeId` | `store:manage` |
| DELETE | `/stores/:storeId` (archive), POST `/stores/:storeId/restore` | `store:manage` + Owner |
| GET | `/stores/:storeId/domains` | any member |
| POST | `/stores/:storeId/domains`, PATCH/DELETE `/stores/:storeId/domains/:domainId`, POST `.../verify` | `store:manage` |
| GET | `/public/domains/:domain` (anonymous) | none |

`GET /public/hosts/:subdomain` now also returns `redirectDomain`. Existing `/store` endpoints are unchanged and accept `X-Store-Id`.

## Store isolation: phases

Decisions: existing data goes to the **oldest store of its tenant**; payments, shipping, tax and marketing settings are **per store**;
**members are assigned to stores** (the Owner reaches all of them); plan limits (`products`, `orders_per_month`, `storage_bytes`) stay
**tenant-wide totals** across the tenant's stores.

| Phase | What | Status |
|---|---|---|
| 1. Schema (`0082`) | `store_id` on the 52 store-specific tables, backfilled, `NOT NULL`, composite FK `(tenant_id, store_id)`; `store_members`; `has_store_access()`; a TEMPORARY insert trigger `fill_store_id()` (selected store, else the oldest non-archived one) | done, tested on PGlite, **not applied to the live database** |
| 2. Database enforcement (`0083`) | requests tell the database the selected store (`app.store_id`, `app.tenant_id`); `current_store_id()` checks it against the user's access; a RESTRICTIVE RLS policy `store_scope` on every store-specific table (52 + the studio/theme tables) shows and accepts only that store's rows (Platform Admins exempt); `stores` / `store_domains` limited to stores the user has access to; child -> parent foreign keys carry `store_id`; `GET/PUT /stores/:id/members` and `storeIds` on `POST /team/members` assign members | done, tested on PGlite, **not applied to the live database** |
| 3. The store must be named (`0084`) | every store-specific route needs `X-Store-Id` (`400 STORE_REQUIRED` otherwise; only team, billing, plan, uploads, organizations and the stores' own management routes are tenant-wide, marked `@TenantWide()`); `current_store_id()` has **no** "oldest store" fallback; currency, timezone and reports come from the selected store; **currency is locked per store** (`store_has_money_data()`); the dashboard always sends the store it works in | done, tested on PGlite, **not applied to the live database** |
| 4a. Storefront and guest checkout (`0085`) | a shopper's request to `/public/stores/:slug/...` is pinned to that one store (an interceptor puts the store in the request context; the checkout role has a RESTRICTIVE `store_pin` policy on every store table; a pin that is not a store of the tenant sees nothing); `get_checkout_store` returns the store id; the public read functions filter by store; legacy catalogue-tree functions are closed to the public | done, tested (11 tests), **not applied to the live database** |
| 4b. Per-store uniqueness, settings and jobs (`0086`) | uniqueness is per store (product slug and SKU, category/collection slug, customer e-mail, order number, discount code, ...; same constraint names); the settings tables (Razorpay, COD, shipping origin and preferences, tax, marketing, order counter) have `PRIMARY KEY (store_id)`; the settings/cart/discount SQL functions work on `effective_store_id()` and fail closed when no store is pinned; a payment webhook is processed in the store whose webhook secret verifies its signature; reservation expiry, payment reconciliation and shipment sync run one store at a time; `fill_store_id()` has no silent default (pinned store, else the parent row's store, else `store_required`; only the database owner gets the oldest store) | done, tested (9 tests), **not applied to the live database** |
| 5. Frontend | per-store currency lock; **Team access** (who works in a store) on the store page; "no store yet" and "no access" states; wording | done (see `store-forge/docs/multi-store.md`) |
| 6. Tests | cross-store and cross-tenant matrix on every route group | `store-isolation-schema.e2e-spec.ts` covers phase 1 |

`catalog_hierarchies`, `catalog_levels`, `catalog_nodes` and `catalog_node_products` exist only in databases that predate the migrations
(nothing in the code uses them); `0082` adds the column when they exist and skips them otherwise.
