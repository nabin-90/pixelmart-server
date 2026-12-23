# PixelMart Server

The API server for **PixelMart**, a marketplace for digital products —
website templates, UI kits, source code, graphics, ebooks, and presentation
templates created by independent sellers.

> **Live URL:** coming soon — this placeholder will be replaced once the
> project is deployed. No production URL exists yet.

## Repositories

PixelMart is split into two separate Git repositories:

- Server (this repo): <https://github.com/nabin-90/pixelmart-server>
- Client: <https://github.com/nabin-90/pixelmart-client>

Authentication itself (sign-up, sign-in, sessions) is hosted by the Next.js
client via Better Auth; this server verifies the JWTs Better Auth issues and
enforces authorization against the shared MongoDB user records.

## Purpose

This API serves the public marketplace catalogue, seller product management,
admin product moderation, admin user management, cart/checkout/orders,
Stripe payments, private digital-file delivery, verified reviews,
aggregation-backed dashboard statistics, seller sales/earnings, admin
order/payment records, and AI product recommendations. It is the authority
for roles and account status: every protected request re-checks the current
database record, so role changes, blocking, and account deletion take effect
on already-issued tokens.

## Main features

- **Public catalogue** — approved products with search, category, price,
  rating, and file-type filters plus sorting; Featured (top rated, max 6)
  and Trending (by recorded `totalSales`) endpoints; public seller profiles
  with allowlisted fields only.
- **Seller product management** — create/list/view/update/archive own
  products; submissions start `pending` and any edit returns a product to
  review.
- **Admin moderation** — approve, reject (reason required), or archive any
  product.
- **Admin user management** — list/view users, change roles
  (`buyer|seller|admin`), block/unblock accounts, with self-demotion,
  self-blocking, and last-active-admin protection enforced transactionally.
- **Categories** — seeded catalogue categories served publicly.
- **Cart, checkout & orders** — one cart per buyer; idempotent checkout
  snapshots prices server-side into orders that stay `pending_payment`
  until payment is verified.
- **Stripe payments** — hosted Checkout Sessions plus a signature-verified
  webhook that is the *only* path to `paid` (terminal); events are recorded
  once in `payment_events` in the same transaction as order updates, and
  each transition increments product `totalSales` exactly once.
- **Private digital files** — seller uploads stored in MongoDB GridFS;
  approval requires an uploaded file; paid buyers stream downloads through
  entitlement-checked endpoints (no public file URLs).
- **Verified reviews & moderation** — only paid-order snapshots confer
  review eligibility (one active review per buyer/product, partial unique
  index); buyer CRUD, seller read-only views, admin soft-removal with a
  required reason; `averageRating`/`reviewCount` recomputed in the same
  transaction as every review mutation.
- **Dashboard statistics (aggregation)** — buyer/seller/admin pipelines
  (`$match/$group/$lookup/$unwind`) over paid snapshots: totals, monthly
  series (latest 12 months), category distribution, best sellers; money in
  integer cents, commission 10% / seller net 90% per sale.
- **Seller sales/earnings & admin records** — per-item paid sales, earnings
  totals + history, and read-only admin order/payment listings with search
  and status filters (there is deliberately no admin mark-paid capability).
- **Pagination** — `page`/`size` (default 1/12, max 50) with sibling
  `pagination: { totalCount, page, totalPages, pageSize }` metadata on the
  public products list and the admin users list.
- **AI recommendations** — `POST /api/ai/recommendations` sends at most 20
  currently public products to Google Gemini (`@google/genai`, server-only
  key) and returns structured JSON; ids are re-validated against the exact
  candidate set and resolved through the public serializer. Transient
  429/503 failures retry within the 20s deadline.
- **Seller applications** — buyer store applications with transactional
  approve-to-seller promotion.

## Technology stack

- **Node.js + Express 5** (JavaScript, ES modules)
- **MongoDB** via the official driver (single shared connection)
- **Jose** for JWT verification against Better Auth's remote JWKS
- **CORS** with an explicit origin allow-list

### Installed npm packages actually used

Dependencies (`package.json`):

| Package | Used for |
| --- | --- |
| `express` | HTTP server, routing, middleware pipeline |
| `mongodb` | Database driver (products, categories, Better Auth user records) |
| `jose` | JWKS-based JWT verification (`verifyJwtToken`) |
| `cors` | Credentialed, allow-listed CORS for the Next.js client |
| `dotenv` | Loading `.env` configuration |
| `stripe` | Checkout Sessions and webhook signature verification |
| `multer` | Multipart handling for seller digital-file uploads |
| `@google/genai` | Gemini client for AI product recommendations (server-side only) |

Dev dependency: `nodemon` (development auto-restart). Tests use Node's
built-in test runner (`node --test`) — no extra test framework.

## Installation

Prerequisites: Node.js 18+ and a MongoDB database (Atlas/replica set
recommended; admin mutations use transactions when available).

```bash
git clone https://github.com/nabin-90/pixelmart-server.git
cd pixelmart-server
npm install
cp .env.example .env         # then fill in real values locally
npm run seed:categories      # seed the product categories (idempotent)
```

## Development commands

```bash
npm run dev                  # nodemon auto-restart (http://localhost:8000)
npm start                    # plain Node server
npm test                     # run the full test suite (node --test)
npm run seed:categories      # upsert the catalogue categories by slug
npm run reconcile:sales      # one-off, idempotent totalSales recompute from paid snapshots
```

## Environment variables

Names only — copy `.env.example` to `.env` and fill in values there. Never
commit `.env`.

| Variable | Purpose |
| --- | --- |
| `PORT` | API listen port |
| `NODE_ENV` | `development` / `production` / `test` |
| `CLIENT_URLS` | Comma-separated allowed browser origins (no trailing slash) |
| `BETTER_AUTH_URL` | Origin of the Next.js client hosting Better Auth; used as JWT issuer/audience and JWKS base |
| `MONGODB_URI` | MongoDB connection string |
| `MONGODB_DB_NAME` | Database name (must be the shared PixelMart database) |
| `STRIPE_SECRET_KEY` | Optional Stripe test-mode secret key (`sk_test_…`); blank disables payment endpoints (503). Server-only |
| `STRIPE_WEBHOOK_SECRET` | Optional Stripe webhook signing secret (`whsec_…`), used by the webhook phase. Server-only |
| `GEMINI_API_KEY` | Optional Google Gemini API key for AI recommendations; blank disables that endpoint (503). Server-only |
| `GEMINI_MODEL` | Gemini model name for recommendations (default `gemini-helium`) |

## Architecture overview

```
src/
  server.js                  Entry point: connect DB, listen, graceful shutdown
  app.js                     Express app: CORS, JSON parsing, route mounting, error handling
  config/
    env.js                   Validated environment config (names only in errors)
    db.js                    Single reusable MongoClient (connectDB/getDB/getMongoClient)
  routes/                    auth (me), health, category, product, seller-product,
                             admin-product, admin-user, seller-profile,
                             seller-application, admin-seller-application, cart,
                             checkout, order, stripe-webhook, review,
                             seller-review, admin-review, seller-sales,
                             admin-order, admin-payment, stats, ai
  controllers/               Thin HTTP adapters over services
  services/                  product, category, user, user-management,
                             seller-profile, seller-application, cart, checkout,
                             stripe, payment-webhook, product-file, review,
                             stats, sales, admin-records, pagination, gemini,
                             ai-recommendations, jwt
  scripts/                   seed-categories, reconcile-product-sales
  middleware/                auth (verifyToken), role (verifyAdmin/Seller/Buyer),
                             ownership, not-found, error-handler
docs/api.md                  Full API reference
test/                        Middleware unit tests + in-process integration tests
```

Request flow: `route → verifyToken → role guard → controller → service →
MongoDB`. Controllers only shape HTTP responses; services own validation
and serialization; identity always comes from the verified token and the
database record, never from request bodies.

### Better Auth JWT verification (JWKS)

The client hosts Better Auth, which issues EdDSA JWTs containing minimal
claims (`id`, `role`). This server verifies each token with `jose` against
the **public JWKS endpoint** of the Better Auth origin
(`<BETTER_AUTH_URL>/api/auth/jwks`, a cached remote JWKS resolver), checking
signature, issuer, audience, expiry, and algorithm. A valid signature alone
is never sufficient: `verifyToken` then cross-checks the claims against the
current Better Auth `user` document in MongoDB —

- user deleted → `401`
- role changed since issuance (stale claim) → `401`
- account blocked → `403`
- database unreachable during the check → `503`

### Role middleware

`src/middleware/role.middleware.js` provides exact-role guards
(`verifyAdmin`, `verifySeller`, `verifyBuyer`) that read **only**
`req.user.role` established by `verifyToken` — roles supplied via body,
query, params, or headers are ignored. Insufficient role → `403`. There are
no silent cross-role grants. Ownership checks for seller resources run in a
separate middleware (`verifyOwnership`, with an admin bypass only where the
route intends it).

### MongoDB connection

`src/config/db.js` keeps one reusable `MongoClient` per process: concurrent
callers share a single connection attempt, failures reset state so a later
call can retry, and errors are generic (no connection strings or topology
details in messages). `getMongoClient()` additionally exposes the client for
transaction sessions (used by admin user management). Users live in the
Better Auth `user` collection (singular) — this server never creates a
separate users collection; passwords live in Better Auth's account
collection and are never read by this API.

### API error response conventions

Every response uses one JSON envelope:

```json
{ "success": true,  "message": "...", "data": { } }
{ "success": false, "message": "..." }
```

Paginated list endpoints additionally return a sibling
`pagination: { totalCount, page, totalPages, pageSize }` object beside
`data` (which stays the page's item array).

Status usage: `400` validation (fields, ids, query params, JSON), `401`
missing/invalid/expired token or stale role, `403` insufficient role,
non-owner, or blocked account, `404` missing or unpublished resource,
`409` invalid state transition (e.g. approving a non-pending product,
demoting/blocking the last active admin), `413` body too large, `502`
upstream AI provider failure after bounded retries, `503`
database unavailable (or an optional external service unconfigured).
Errors never include stack traces or credentials; 5xx messages are
generic. See **[docs/api.md](./docs/api.md)** for the full route reference.

## Deliberately not implemented yet

Automated seller payouts / Stripe Connect (commission and net earnings are
calculated and reported, never disbursed), pagination beyond the public
products and admin users lists, and download-history analytics beyond the
per-item `lastDownloadedAt` stamp used by buyer statistics. Everything else
listed above is implemented and covered by the integration test suite.
`averageRating`/`reviewCount` are recomputed from active reviews on every
review mutation; `totalSales` increments exactly once per item when the
verified webhook transitions an order to `paid` (use
`npm run reconcile:sales` to recompute it from paid snapshots).
