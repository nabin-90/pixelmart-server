# PixelMart API Reference

Base URL: `http://localhost:8000` (local development)

All responses use one shape:

```json
{ "success": true, "message": "...", "data": { } }
{ "success": false, "message": "..." }
```

## Authentication

Protected routes require a Better Auth JWT (issued by the Next.js
client, verified by this server against its public JWKS endpoint):

```
Authorization: Bearer <JWT>
```

- Missing/invalid/expired token → `401`
- Authenticated but insufficient role → `403`
- Database unavailable during auth check → `503`

Roles are exact: `buyer`, `seller`, `admin`. Seller identity always
comes from the verified token — never from the request body.

## Public routes (no auth)

| Route | Description |
| --- | --- |
| `GET /` | API welcome message |
| `GET /api/health` | Server + MongoDB ping status |
| `GET /api/categories` | Active categories, sorted by `sortOrder` |
| `GET /api/products` | Approved products (search/filter/sort below) |
| `GET /api/products/featured` | Up to 6 approved products (top rated) |
| `GET /api/products/trending` | Approved products by `totalSales` desc |
| `GET /api/products/:id` | One approved product (`400` invalid id, `404` missing/unpublished) |
| `GET /api/sellers/featured` | Up to 4 featured sellers (active sellers with ≥1 approved product, most approved products first; `[]` when none eligible) |
| `GET /api/sellers/:id` | Public seller profile + their approved products (`400` invalid id, `404` missing, non-seller, or blocked account) |

### Product list query parameters (all combinable)

| Parameter | Meaning |
| --- | --- |
| `search` (alias `q`) | Text search over name, description, tags, software, seller name (regex-escaped server-side) |
| `category` | Category slug (e.g. `ui-kits`) |
| `categoryId` | Category id (24-hex ObjectId) |
| `minPrice`, `maxPrice` | Effective (`finalPrice`) price range, inclusive, ≥ 0 |
| `minRating` | Minimum `averageRating`, 0–5 |
| `fileType` | Exact file type, case-insensitive (e.g. `ZIP`) |
| `sort` | `price-low-to-high` \| `price-high-to-low` \| `recently-added` (default) \| `best-selling` |
| `page` | 1-based page number (default `1`) |
| `size` | Page size, 1–50 (default `12`) |

Invalid values → `400`. Search/filters/sort apply before
pagination. The response envelope keeps `data` as the current
page's item array and adds a sibling
`pagination: { totalCount, page, totalPages, pageSize }`
(`totalPages` is `0` when nothing matches). Example:
`GET /api/products?search=kit&page=2&size=12` →
`{ success: true, message: "…", data: […12 items…], pagination: { totalCount: 30, page: 2, totalPages: 3, pageSize: 12 } }`.

Public product responses never include `rejectionReason` or internal
fields. They do include `sellerId` + `sellerName` — the minimum public
identity needed to link to a seller profile.

### Public seller profile

`GET /api/sellers/:id` returns only allowlisted public fields:

```json
{
  "success": true,
  "message": "Seller profile fetched successfully",
  "data": {
    "seller": {
      "id": "24-hex",
      "name": "Jane Creator",
      "image": "https://example.com/avatar.jpg",
      "bio": "Maker of UI kits.",
      "approvedProductCount": 3
    },
    "products": ["approved public products, newest first"]
  }
}
```

Only accounts whose role is `seller` are returned. Email, phone,
account status, and all other user fields are never exposed.
Products are filtered to `status: "approved"` (hence
non-archived) for that seller. No authentication is required.

### Featured sellers

`GET /api/sellers/featured` returns `data` as an array of at most 4
sellers, each with the same allowlisted shape as above
(`id`, `name`, `image`, `bio`, `approvedProductCount`). Eligibility:
accounts with `role: "seller"` **and** `status: "active"` that have
at least one approved (non-archived) product. Results are sorted by
`approvedProductCount` descending (newest relevant seller first on
ties). Counts come from ordinary per-seller `countDocuments`
queries — no aggregation, no pagination. When no seller is
eligible, `data` is an empty array. The static `/featured` route is
registered before `/:id`. Blocked sellers are never featured and
their profile returns `404` (indistinguishable from a missing
seller; status is never exposed).

### Blocked sellers on public product surfaces

Blocking a seller removes all public visibility: their approved
products are excluded from `GET /api/products` (including search),
`/api/products/featured`, `/api/products/trending`, and product
detail (`404`), as well as from seller profiles and featured
sellers. Admin/seller back-office views are unaffected.

## Authenticated identity

| Route | Auth | Role |
| --- | --- | --- |
| `GET /api/auth/me` | Bearer JWT | any | Returns `{ id, role, status }` only |

## Seller application routes (submit: buyer role; read own: any authenticated user)

Buyers apply to become sellers; admins review. Applications live in
their own `seller_applications` collection with statuses
`pending | approved | rejected`. At most one pending application per
applicant (partial unique index; duplicates → `409`). Applicant
identity always comes from the verified token — never the body.

| Route | Description |
| --- | --- |
| `POST /api/seller-applications` | Submit application (`201`). Required: `{ "storeName": "≤120 chars", "storeDescription": "≤500 chars" }`; optional `applicationNote` (≤500). Extra fields → `400`. Sellers/admins → `403`, blocked buyers → `403`, duplicate pending → `409` |
| `GET /api/seller-applications/me` | Own latest application, or `data: null` when none. Any authenticated, non-blocked user (so approved sellers can retrieve their approved application after signing in again); always scoped to the caller |

Application shape: `{ id, applicantId, status, storeName,
storeDescription, applicationNote, rejectionReason, reviewedBy,
reviewedAt, createdAt, updatedAt }` (legacy records submitted before
store fields existed serialize them as `null`).
Rejected applicants may submit a new application. Approval promotes
the applicant to `seller` (existing buyer JWTs then mismatch the
database role and get `401` until refreshed).

## Cart routes (Bearer JWT + buyer role)

One cart per buyer (`carts` collection, unique index on `buyerId`).
Items store only product references — prices are never stored or
trusted from the client. Every response re-resolves items against
the live public availability rule (product `approved` **and** seller
not blocked) and recomputes totals from server-owned `finalPrice`.

| Route | Description |
| --- | --- |
| `GET /api/cart` | Own cart: `{ buyerId, items, totalAmount, itemCount, availableItemCount, updatedAt }`. Each item: `{ productId, addedAt, available, product }` where `product` is the public product serializer when available, else `null`. `totalAmount` sums available items only (cents-safe) |
| `POST /api/cart/items` (`201`) | Add item. Body `{ "productId": "24-hex" }` only — extra fields (prices, seller/buyer ids) → `400`; malformed id → `400`; missing product → `404`; pending/archived/blocked-seller product → `409`; already in cart → `409` |
| `DELETE /api/cart/items/:productId` | Remove own item; returns the updated resolved cart. Malformed id → `400`; item not in cart → `404` |

Sellers and admins get `403`; anonymous `401`; blocked buyers `403`.
Quantity is fixed at 1 per product (one license per buyer) — there is
no quantity field. Checkout/orders are a later phase; nothing here
marks anything paid.

## Checkout & order routes (Bearer JWT + buyer role)

Checkout converts the buyer's cart into an order in one transaction,
priced exclusively from current server product data. Orders are
created as `pending_payment` — **never `paid` at creation**; only
the verified webhook below may mark them paid, and `totalSales` is
not incremented here.

| Route | Description |
| --- | --- |
| `POST /api/checkout` | Body `{ "idempotencyKey": "8–128 chars" }` only (extra fields → `400`). Revalidates every cart item (approved + seller active); recomputes prices and snapshots them into the order; creates the order and clears the cart atomically. Empty cart → `400`; any unavailable item → `409` with the cart unchanged. Success → `201` |
| `GET /api/orders` | Own orders, newest first |
| `GET /api/orders/:id` | Own order only (`404` for another buyer's order, `400` for malformed id) |
| `POST /api/orders/:id/checkout-session` | Create or reuse a Stripe Checkout Session for an own `pending_payment` order and return `{ url, order }` for redirect. Paid orders return `url: null` with no Stripe call. Missing Stripe config → `503` |
| `GET /api/orders/:orderId/download/:productId` | Stream a purchased product's private GridFS file. Buyer-only; requires the caller's own order to be `paid` and to contain the product. Streams bytes with stored content type, attachment filename, `nosniff`, and `private, no-store` caching — never a public URL. Archived products remain downloadable from paid orders |

Idempotency: orders carry a unique `{buyerId, idempotencyKey}` index.
Repeating a checkout with the same key — including concurrent
retries — returns the existing order (`200`) without creating a
duplicate or re-clearing anything. A different key on an empty cart
is a fresh `400`.

Order shape: `{ id, buyerId, items: [{ productId, sellerId,
sellerName, name, unitPrice, regularPrice, discountPrice }],
totalAmount, status: "pending_payment", idempotencyKey, createdAt,
updatedAt, payment }`. Prices are snapshots at checkout time, so later seller
price edits never change a placed order. No payment secrets, secrets,
or private product files are ever included.

Checkout Sessions are built exclusively from those snapshots (USD,
quantity 1 per item, order/buyer metadata), at most one open session
per order is reused, and expired sessions are replaced with a new
one (per-attempt Stripe idempotency keys; a unique partial index
guards `payment.sessionId`). The serialized `payment` summary is
`{ provider, sessionStatus, paidAt }` only — session and
payment-intent ids are internal. Creating a session never marks an
order paid; only a verified Stripe webhook may do that. Orders
become `paid` only through the verified Stripe webhook below —
never through browser redirects.

| Route | Description |
| --- | --- |
| `POST /api/stripe/webhook` | Stripe webhook (no JWT; signature-verified over the raw body with `STRIPE_WEBHOOK_SECRET`). Invalid/missing signature → `400`; handled/duplicate/ignored events → `200 {received:true}`; processing/database failures → `500` so Stripe retries. Every event id is recorded once in `payment_events` in the same transaction as any order update |

Handled events: `checkout.session.completed` marks the order `paid`
only when the session matches the currently stored session, holds
`mode:"payment"`, `currency:"usd"`, `amount_total` equal to the order
snapshot total in cents, `metadata.buyerId` matching the order buyer,
and `payment_status:"paid"` (recording the payment intent and
`paidAt`). Unpaid completions, `checkout.session.expired`, and
`payment_intent.payment_failed` / `checkout.session.async_payment_failed`
record session/error state (sanitized `lastPaymentError`) and leave
the order `pending_payment`; stale-session events never modify the
current session, and `paid` is terminal.

## Review routes

Verified purchase reviews in their own `reviews` collection.
Eligibility is derived exclusively from the buyer's own `paid`
order snapshots: the product must appear in a paid order and the
reviewer must not be the product's seller. At most one active
review per buyer/product (partial unique index on
`isRemoved: false`; duplicates → `409`). Buyer deletion hard-deletes
the review; admin removal soft-removes it (`removedBy`,
`removedReason`, `removedAt`) and the buyer may then re-review.
Every create/update/delete/removal recomputes the product's
`averageRating` (active reviews only, one decimal) and `reviewCount`
in the same guarded transaction.

| Route | Auth | Description |
| --- | --- | --- |
| `POST /api/reviews` | Bearer JWT + buyer | Create review (`201`). Body: `{ "productId", "rating": 1-5 integer, "comment": "≤1000 chars" }` only — extra fields (incl. buyer/seller/order ids) → `400`. No paid order snapshot → `403`; own product → `403`; duplicate active → `409`; unknown product → `404` |
| `GET /api/reviews/me` | Bearer JWT + buyer | Caller's active reviews, newest first, with product summary |
| `PATCH /api/reviews/:id` | Bearer JWT + buyer | Update own active review (`rating` and/or `comment`; at least one required). Another buyer's review → `404` |
| `DELETE /api/reviews/:id` | Bearer JWT + buyer | Hard-delete own active review. Another buyer's review → `404` |
| `GET /api/products/:id/reviews` | Public | Active reviews for a publicly available product (`404` otherwise), newest first. Reviewer exposes only `name`/`image` |
| `GET /api/reviews/featured` | Public | Up to 4 newest genuine active reviews on publicly available products, with reviewer and product information |
| `GET /api/seller/reviews?productId=&rating=` | Bearer JWT + seller | Read-only list of reviews on the caller's own products (via stored order-snapshot `sellerId`). No seller write endpoints exist |
| `GET /api/admin/reviews?productId=&rating=&removed=` | Bearer JWT + admin | All reviews with moderation fields; `removed` must be `true`/`false` when present |
| `PATCH /api/admin/reviews/:id/remove` | Bearer JWT + admin | Soft-remove with required `{ "reason": "≤1000 chars" }`. Already removed → `409` |

## Dashboard statistics routes (Bearer JWT + role)

Aggregation-backed statistics scoped to the verified token user —
no client-supplied ids are accepted. Money is aggregated in
integer cents from paid order snapshots (`items.unitPrice` charged
at purchase) and returned as USD dollars. Commission is 10% per
sale (rounded per item), seller net earnings the remaining 90%.
Paid downloads stamp `items[].lastDownloadedAt` on the order for
recent-download statistics; no separate analytics collection.

| Route | Role | Description |
| --- | --- | --- |
| `GET /api/stats/buyer` | buyer | `{ totalPurchases, totalSpent, downloadableProducts, totalReviews, recentPurchases[5], recentDownloads[5] }` from the caller's paid orders only |
| `GET /api/stats/seller` | seller | Product counts by status, units/gross/commission/net from paid snapshots with this seller's `sellerId`, active-review average rating, latest-12-months series, top-5 best sellers |
| `GET /api/stats/admin` | admin | User counts by role, product totals + pending, order total, verified revenue (paid only), monthly sales/revenue, monthly registrations, category distribution |

Monthly series always contain the latest 12 calendar months
(UTC, oldest first, zero-filled).

## AI recommendations route (public)

`POST /api/ai/recommendations` — public product-discovery
endpoint calling Google Gemini server-side (`@google/genai`;
key/model from server-only `GEMINI_API_KEY` / `GEMINI_MODEL`,
default model `gemini-helium`). Body: `{ "message": "…" }` only
(non-empty after trim, ≤500 chars; extra fields → `400`). The
server offers Gemini at most 20 currently public products
(approved, active seller; bounded public fields only, never file
ids) and asks for strict JSON `{ reply, recommendedIds }`.
Returned ids are re-validated against that exact candidate set
and resolved through the public product serializer (max 4, model
order); hallucinated ids are dropped. Responses:
`200 { data: { reply, recommendations: [public product…] } }`
(empty list + honest reply when nothing suits or the catalog is
empty; unparseable model output falls back the same way),
`400` invalid message, `503` Gemini not configured,
`502` provider failure/timeout. No keys or raw provider errors
are ever exposed.

## Seller sales & earnings routes (Bearer JWT + seller role)

Read-only per-item sales and totals from the seller's own paid
order snapshots (snapshot `unitPrice`, integer-cents math,
commission 10% per item, net 90%). No buyer information exposed.

| Route | Description |
| --- | --- |
| `GET /api/seller/sales` | Every paid sale item for this seller, newest first: `{ orderId, productId, productName, purchaseDate, quantity, grossSale, commission, netEarnings }` |
| `GET /api/seller/earnings` | `{ totalGrossSales, totalCommission, totalNetEarnings, totalUnitsSold, earningsHistory[12 months] }` |

## Admin order & payment record routes (Bearer JWT + admin role)

Read-only. There is no endpoint to mark an order paid — only the
signature-verified Stripe webhook transitions orders. Serializers
never expose Stripe session ids, idempotency keys, secrets, or
card data; the verified PaymentIntent id appears for admins only
as the transaction identifier (unpaid orders report `null`).

| Route | Description |
| --- | --- |
| `GET /api/admin/orders?search=&status=` | Orders newest first with buyer name/email, items, total, status, dates. `search` matches order id (24-hex) or buyer email (case-insensitive contains); `status` is `paid` or `pending_payment` (invalid → `400`) |
| `GET /api/admin/orders/:id` | Order detail with safe payment summary (`provider`, `sessionStatus`, `transactionId`, `paidAt`, sanitized `lastPaymentError`) and recent webhook events (`type`, `processedAt`) |
| `GET /api/admin/payments?search=&status=` | One row per order: `transactionId` (PaymentIntent when available, else `null`), order id, buyer, gateway, amount, payment status, validation date (`paidAt`), session status, sanitized payment error, latest webhook event. `search` matches transaction id or order id; `status` filters order status |

## Seller routes (Bearer JWT + seller role)

| Route | Description |
| --- | --- |
| `POST /api/seller/products` | Create product (starts `pending`) |
| `GET /api/seller/products?status=` | Own products, optional status filter |
| `GET /api/seller/products/:id` | Own product (`403` if not owner, `404` if missing, `400` if id malformed) |
| `PATCH /api/seller/products/:id` | Update own product; any change resets status to `pending` and clears the rejection reason |
| `DELETE /api/seller/products/:id` | Archive own product (soft delete; never publicly visible) |
| `POST /api/seller/products/:id/file` | Upload/replace the product's private digital file (multipart, single `file` field, ≤100 MB). Only the owning seller. See below |
| `POST /api/seller/products/:id/file-uploads` | Create a chunked upload session (Vercel-safe). Body `{fileName, mimeType, sizeBytes}` only; returns `{sessionId, chunkSize (3MiB), totalChunks, expiresAt}` |
| `GET /api/seller/products/:id/file-uploads/:sessionId` | Session status + `receivedIndexes` (resume support); expired sessions are cleaned up and return `410` |
| `PUT /api/seller/products/:id/file-uploads/:sessionId/chunks/:index` | Raw `application/octet-stream` chunk (exactly the expected length; SHA-256 verified server-side). Identical retry → `200 {duplicate:true}`; conflicting bytes → `409` |
| `POST /api/seller/products/:id/file-uploads/:sessionId/complete` | Validate completeness/size/signatures, assemble chunks in order into GridFS, attach via the normal flow (product back to `pending`, old file swapped out). Idempotent; concurrent completes yield one final file |
| `DELETE /api/seller/products/:id/file-uploads/:sessionId` | Abort an unfinished session (manifest + chunks removed; attached product file never touched) |

Chunked uploads store manifest/chunks as temporary GridFS files in
the same `product_files` bucket (never publicly exposed, deleted on
finalize/abort/expiry) and support the full 100 MB limit under
Vercel's ~4.5 MB per-request cap. The single-request endpoint above
remains for compatibility.

Digital files are stored privately in MongoDB GridFS
(`product_files` bucket) — never exposed through public URLs.
Allowed extensions/MIME/signatures are server-validated
(`zip`, `epub`, `pdf`, `png`, `jpg/jpeg`, `gif`, `webp`, `txt`,
`mp4`); mismatches and oversized files are rejected (`400`/`413`).
On success the product's `digitalFile` metadata is saved (the
GridFS id itself is **never serialized** — seller/admin responses
carry only `{originalName, mimeType, sizeBytes, uploadedAt}`, public
responses only `hasDigitalFile: boolean`), legacy `fileType`/`fileSize`
are synchronized from the uploaded file, and the product returns to
`pending` (replacement deletes the previous file after the swap;
storage/DB failures compensate by deleting the new file).

Create/update body (server-controlled fields `sellerId`, `slug`,
`status`, `finalPrice`, `averageRating`, `totalSales`,
`rejectionReason` are ignored if sent):

```json
{
  "name": "Required, ≤120 chars",
  "shortDescription": "Required, ≤500 chars",
  "description": "Required, ≤20000 chars",
  "categoryId": "24-hex id of an active category",
  "thumbnail": "Required valid http(s) URL",
  "previewImages": ["optional http(s) URLs, max 10"],
  "regularPrice": 49,
  "discountPrice": 29,
  "tags": ["optional", "lowercased", "deduplicated"],
  "software": "Figma",
  "fileType": "ZIP",
  "fileSize": 45600000
}
```

`finalPrice` is computed server-side (`discountPrice ?? regularPrice`).
`fileSize` accepts a byte count (number) or a short display string
(e.g. `"45 MB"`).

## Admin routes (Bearer JWT + admin role)

| Route | Description |
| --- | --- |
| `GET /api/admin/products?status=` | All products, optional status filter (`pending\|approved\|rejected\|archived`) |
| `PATCH /api/admin/products/:id/approve` | Approve a pending product (`409` if not pending, or if no digital file has been uploaded yet) |
| `PATCH /api/admin/products/:id/reject` | Body `{ "reason": "..." }` required; stores `rejectionReason` |
| `PATCH /api/admin/products/:id/archive` | Archive a product (idempotent) |
| `DELETE /api/admin/products/:id` | Archive (safe delete; record retained) |

Admins see `rejectionReason`; sellers see their own product's
rejection reason. The public never does.

## Admin seller-application routes (Bearer JWT + admin role)

| Route | Description |
| --- | --- |
| `GET /api/admin/seller-applications?status=` | All applications, optional status filter (`pending\|approved\|rejected`, invalid → `400`); newest first; each includes allowlisted `applicant` (`id, name, email, image, bio`) |
| `GET /api/admin/seller-applications/:id` | One application + applicant (`400` malformed id, `404` missing) |
| `PATCH /api/admin/seller-applications/:id/approve` | Empty body only. In one transaction: marks pending application approved (reviewer + date) and promotes a buyer applicant to `seller`. Already-seller/admin applicants keep their role. Non-pending → `409`; blocked applicant → `409` |
| `PATCH /api/admin/seller-applications/:id/reject` | Body `{ "reason": "..." }` required (trimmed, ≤1000 chars, no extra fields → `400` otherwise). Stores reason/reviewer/date; role unchanged. Non-pending → `409` |

Approving/rejecting is serialized with admin user mutations and runs
in a MongoDB transaction when supported. Completed applications
cannot be re-reviewed (`409`).

## Admin user routes (Bearer JWT + admin role)

| Route | Description |
| --- | --- |
| `GET /api/admin/users?page=&size=` | Users oldest-first, paginated (`page` default 1, `size` default 12, max 50; invalid → `400`); sibling `pagination: { totalCount, page, totalPages, pageSize }` beside the `data` array; allowlisted fields only (name, email, role, status, image, phone, bio, emailVerified, createdAt, updatedAt) |
| `GET /api/admin/users/:id` | One user (`404` if missing) |
| `PATCH /api/admin/users/:id/role` | Body `{ "role": "buyer\|seller\|admin" }` only; extra fields or invalid role → `400`; self-demotion or demoting the last active admin → `409` |
| `PATCH /api/admin/users/:id/block` | Sets status `blocked` (idempotent); self-block or blocking the last active admin → `409` |
| `PATCH /api/admin/users/:id/unblock` | Restores status `active` (idempotent) |

Role/status guards run inside a MongoDB transaction under a
process-level mutation lock, counting only active admins. Changing
a role invalidates outstanding JWTs for that user (role claim no
longer matches the database record → `401`); blocking makes
`verifyToken` return `403`.

## Error codes

| Code | Meaning |
| --- | --- |
| `400` | Validation failed (fields, ids, prices, query params, JSON) |
| `401` | Missing/invalid/expired token, stale role, deleted user |
| `403` | Insufficient role, not the owner, blocked account |
| `404` | Route or product not found / not publicly visible |
| `409` | Invalid status transition (e.g. approving a non-pending product) |
| `413` | Request body too large |
| `503` | Database unavailable (health check or auth lookup) |

Unique errors never expose stack traces, tokens, or credentials.

## Limitations (by design, later phases)

- Digital files upload to private GridFS storage (see Seller
  routes), approval requires an uploaded file, but there are no
  download endpoint above streams paid buyers' files.
- No commissions, recommendations, or pagination beyond the
  public products and admin users lists yet. (Cart, checkout,
  orders, Stripe payments, paid-order downloads, verified
  reviews, and aggregation-backed dashboard statistics exist
  above.)
- `averageRating` / `reviewCount` are recomputed from active reviews
  on every review mutation; `totalSales` is a server-owned counter
  (currently `0`). None can be set by clients.

## Category seeding

```bash
npm run seed:categories   # idempotent upsert by slug
```

Seeds: Website Templates, UI Kits, Source Code, Graphics,
Illustrations, Ebooks, Presentation Templates.
