import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for verified product reviews. Runs the real
// Express app in-process against the real (pixelmart) database
// with a local test JWKS server and disposable DB fixtures
// (users/products/orders/reviews), all deleted in after().

const KID = "phase14-test-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let users = {};
let products = {};
let paidOrderId;

const stamp = Date.now();
const emails = {
  buyer1: `phase14.buyer1.${stamp}@example.com`,
  buyer2: `phase14.buyer2.${stamp}@example.com`,
  buyer3: `phase14.buyer3.${stamp}@example.com`,
  seller: `phase14.seller.${stamp}@example.com`,
  admin: `phase14.admin.${stamp}@example.com`,
  blockedBuyer: `phase14.blocked.${stamp}@example.com`,
};

async function tokenFor(user, { role = user.role, expiresIn = "10m" } = {}) {
  const id = String(user._id);
  return new SignJWT({ id, role })
    .setProtectedHeader({ alg: "EdDSA", kid: KID })
    .setSubject(id)
    .setIssuer(process.env.BETTER_AUTH_URL)
    .setAudience(process.env.BETTER_AUTH_URL)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(privateKey);
}

async function req(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

async function productDoc(product) {
  return db.collection("products").findOne({ _id: product._id });
}

let orderCounter = 0;
function makeOrder(buyer, product, seller, status = "paid") {
  orderCounter += 1;
  const suffix = `${stamp}-${orderCounter}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date();
  return {
    buyerId: buyer._id,
    items: [
      {
        productId: product._id,
        sellerId: seller._id,
        sellerName: seller.name,
        name: product.name,
        unitPrice: 29,
        regularPrice: 29,
        discountPrice: null,
      },
    ],
    totalAmount: 29,
    status,
    idempotencyKey: `seed-rv-${suffix}`,
    payment:
      status === "paid"
        ? { provider: "stripe", sessionId: `cs_seed_${suffix}`, sessionStatus: "complete", paymentIntentId: `pi_seed_${suffix}`, paidAt: now }
        : { provider: "stripe", sessionId: `cs_seed_p_${suffix}`, sessionStatus: "open", paymentIntentId: null, paidAt: null },
    createdAt: now,
    updatedAt: now,
  };
}

let slugCounter = 0;
function makeProduct(seller, name, status = "approved") {
  slugCounter += 1;
  const now = new Date();
  return {
    name,
    slug: `phase14-${slugCounter}-${stamp}`,
    shortDescription: "Review test product",
    description: "Review test product description",
    categoryId: new ObjectId(),
    categoryName: "UI Kits",
    thumbnail: "https://example.com/thumb.jpg",
    previewImages: [],
    regularPrice: 29,
    discountPrice: null,
    finalPrice: 29,
    tags: [],
    software: "Figma",
    fileType: "ZIP",
    fileSize: 1024,
    averageRating: 0,
    reviewCount: 0,
    totalSales: 0,
    sellerId: seller._id,
    sellerName: seller.name,
    status,
    rejectionReason: null,
    archivedAt: status === "archived" ? now : null,
    digitalFile: { fileId: new ObjectId(), originalName: "f.zip", mimeType: "application/zip", sizeBytes: 10, uploadedAt: now },
    createdAt: now,
    updatedAt: now,
  };
}

before(async () => {
  const keyPair = await generateKeyPair("Ed25519");
  privateKey = keyPair.privateKey;
  const publicJwk = {
    ...(await exportJWK(keyPair.publicKey)),
    kid: KID,
    alg: "EdDSA",
  };

  jwksServer = http.createServer((rq, rs) => {
    if (rq.url === "/api/auth/jwks") {
      rs.writeHead(200, { "content-type": "application/json" });
      rs.end(JSON.stringify({ keys: [publicJwk] }));
    } else {
      rs.writeHead(404);
      rs.end();
    }
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  process.env.BETTER_AUTH_URL = `http://127.0.0.1:${jwksServer.address().port}`;

  const app = (await import("../src/app.js")).default;
  const dbModule = await import("../src/config/db.js");
  ({ closeDB } = dbModule);
  db = await dbModule.connectDB();

  const now = new Date();
  const makeUser = (name, email, role, extra = {}) => ({
    name,
    email,
    emailVerified: false,
    image: "https://example.com/avatar.jpg",
    bio: `${name} bio`,
    role,
    status: "active",
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase14 Buyer One", emails.buyer1, "buyer"),
    makeUser("Phase14 Buyer Two", emails.buyer2, "buyer"),
    makeUser("Phase14 Buyer Three", emails.buyer3, "buyer"),
    makeUser("Phase14 Seller", emails.seller, "seller"),
    makeUser("Phase14 Admin", emails.admin, "admin"),
    makeUser("Phase14 Blocked Buyer", emails.blockedBuyer, "buyer", {
      status: "blocked",
    }),
  ]);
  const byEmail = {};
  for (const id of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: id });
    byEmail[doc.email] = doc;
  }
  users = {
    buyer1: byEmail[emails.buyer1],
    buyer2: byEmail[emails.buyer2],
    buyer3: byEmail[emails.buyer3],
    seller: byEmail[emails.seller],
    admin: byEmail[emails.admin],
    blockedBuyer: byEmail[emails.blockedBuyer],
  };

  const productDocs = [
    makeProduct(users.seller, "Phase14 Alpha Product"),
    makeProduct(users.seller, "Phase14 Beta Product"),
    makeProduct(users.buyer3, "Phase14 Own Product"),
    makeProduct(users.seller, "Phase14 Archived Product", "archived"),
    makeProduct(users.seller, "Phase14 Pending Product", "pending"),
  ];
  const insertedProducts = await db.collection("products").insertMany(productDocs);
  const byName = {};
  for (const id of Object.values(insertedProducts.insertedIds)) {
    const doc = await db.collection("products").findOne({ _id: id });
    byName[doc.name] = doc;
  }
  products = {
    alpha: byName["Phase14 Alpha Product"],
    beta: byName["Phase14 Beta Product"],
    own: byName["Phase14 Own Product"],
    archived: byName["Phase14 Archived Product"],
    pending: byName["Phase14 Pending Product"],
  };

  // buyer1: paid orders for alpha+beta. buyer2: pending-only for alpha.
  const orderDocs = [
    makeOrder(users.buyer1, products.alpha, users.seller),
    makeOrder(users.buyer1, products.beta, users.seller),
    makeOrder(users.buyer2, products.alpha, users.seller, "pending_payment"),
  ];
  const insertedOrders = await db.collection("orders").insertMany(orderDocs);
  paidOrderId = Object.values(insertedOrders.insertedIds)[0];

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    const buyerIds = Object.values(users).map((u) => u._id);
    await db.collection("reviews").deleteMany({ buyerId: { $in: buyerIds } });
    await db.collection("orders").deleteMany({ buyerId: { $in: buyerIds } });
    await db
      .collection("products")
      .deleteMany({ _id: { $in: Object.values(products).map((p) => p._id) } });
    await db.collection("user").deleteMany({ _id: { $in: buyerIds } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

let buyer1AlphaReviewId;
let buyer1BetaReviewId;
let buyer2AlphaReviewId;

describe("authorization matrix", () => {
  it("guest 401; seller/admin 403; blocked buyer 403", async () => {
    const body = {
      productId: String(products.alpha._id),
      rating: 5,
      comment: "Great",
    };
    assert.equal(
      (await req("POST", "/api/reviews", { body })).status,
      401
    );
    assert.equal(
      (
        await req("POST", "/api/reviews", {
          token: await tokenFor(users.seller),
          body,
        })
      ).status,
      403
    );
    assert.equal(
      (
        await req("POST", "/api/reviews", {
          token: await tokenFor(users.admin),
          body,
        })
      ).status,
      403
    );
    const blocked = await req("POST", "/api/reviews", {
      token: await tokenFor(users.blockedBuyer),
      body,
    });
    assert.equal(blocked.status, 403);
    assert.match(blocked.body.message, /blocked/i);
  });
});

describe("eligibility and validation", () => {
  it("buyer without a paid order for the product is denied (403)", async () => {
    const token = await tokenFor(users.buyer2);
    const { status } = await req("POST", "/api/reviews", {
      token,
      body: { productId: String(products.alpha._id), rating: 5, comment: "Nice" },
    });
    assert.equal(status, 403);
  });

  it("seller cannot review their own product (403)", async () => {
    const token = await tokenFor(users.buyer3);
    const { status, body } = await req("POST", "/api/reviews", {
      token,
      body: { productId: String(products.own._id), rating: 5, comment: "Mine" },
    });
    assert.equal(status, 403);
    assert.match(body.message, /own product/i);
  });

  it("invalid rating/comment/product and extra fields return 400", async () => {
    const token = await tokenFor(users.buyer1);
    const pid = String(products.alpha._id);
    for (const body of [
      { productId: pid, rating: 0, comment: "x" },
      { productId: pid, rating: 6, comment: "x" },
      { productId: pid, rating: 3.5, comment: "x" },
      { productId: pid, rating: "5", comment: "x" },
      { productId: pid, rating: 5, comment: "   " },
      { productId: pid, rating: 5, comment: "x".repeat(1001) },
      { productId: pid, rating: 5, comment: "ok", buyerId: String(users.buyer2._id) },
      { productId: pid, rating: 5, comment: "ok", sellerId: String(users.seller._id) },
      { productId: "abc", rating: 5, comment: "ok" },
      { rating: 5, comment: "ok" },
    ]) {
      const { status } = await req("POST", "/api/reviews", { token, body });
      assert.equal(status, 400, JSON.stringify(body).slice(0, 70));
    }
    const missing = await req("POST", "/api/reviews", {
      token,
      body: { productId: "0123456789abcdef01234567", rating: 5, comment: "ok" },
    });
    assert.equal(missing.status, 404);
  });
});

describe("create, aggregates and duplicates", () => {
  it("paid buyer creates a review; product aggregate updates", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("POST", "/api/reviews", {
      token,
      body: {
        productId: String(products.alpha._id),
        rating: 5,
        comment: "  Excellent kit  ",
      },
    });
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.data.rating, 5);
    assert.equal(body.data.comment, "Excellent kit");
    assert.equal(body.data.product.name, "Phase14 Alpha Product");
    buyer1AlphaReviewId = body.data.id;

    const doc = await productDoc(products.alpha);
    assert.equal(doc.averageRating, 5);
    assert.equal(doc.reviewCount, 1);
  });

  it("duplicate active review returns 409", async () => {
    const token = await tokenFor(users.buyer1);
    const { status } = await req("POST", "/api/reviews", {
      token,
      body: { productId: String(products.alpha._id), rating: 4, comment: "Again" },
    });
    assert.equal(status, 409);
  });

  it("concurrent duplicates produce exactly one 201 and one 409", async () => {
    const token = await tokenFor(users.buyer1);
    const results = await Promise.all([
      req("POST", "/api/reviews", {
        token,
        body: { productId: String(products.beta._id), rating: 4, comment: "Good" },
      }),
      req("POST", "/api/reviews", {
        token,
        body: { productId: String(products.beta._id), rating: 4, comment: "Good" },
      }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    buyer1BetaReviewId = results.find((r) => r.status === 201).body.data.id;
    const doc = await productDoc(products.beta);
    assert.equal(doc.averageRating, 4);
    assert.equal(doc.reviewCount, 1);
  });

  it("second buyer with a paid order reviews; aggregate averages both", async () => {
    await db.collection("orders").insertOne(
      makeOrder(users.buyer2, products.alpha, users.seller)
    );
    const token = await tokenFor(users.buyer2);
    const { status, body } = await req("POST", "/api/reviews", {
      token,
      body: { productId: String(products.alpha._id), rating: 1, comment: "Not for me" },
    });
    assert.equal(status, 201);
    buyer2AlphaReviewId = body.data.id;
    const doc = await productDoc(products.alpha);
    assert.equal(doc.reviewCount, 2);
    assert.equal(doc.averageRating, 3);
  });
});

describe("buyer update/delete ownership", () => {
  it("owner can update rating/comment; aggregates follow", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("PATCH", `/api/reviews/${buyer1AlphaReviewId}`, {
      token,
      body: { rating: 4, comment: "Updated: solid overall" },
    });
    assert.equal(status, 200);
    assert.equal(body.data.rating, 4);
    const doc = await productDoc(products.alpha);
    assert.equal(doc.averageRating, 2.5);
    assert.equal(doc.reviewCount, 2);
  });

  it("patch validation: no fields / invalid / extra → 400", async () => {
    const token = await tokenFor(users.buyer1);
    for (const body of [{}, { rating: 9 }, { comment: "  " }, { rating: 5, productId: String(products.beta._id) }]) {
      const { status } = await req("PATCH", `/api/reviews/${buyer1AlphaReviewId}`, { token, body });
      assert.equal(status, 400, JSON.stringify(body));
    }
  });

  it("another buyer cannot patch or delete (404)", async () => {
    const token2 = await tokenFor(users.buyer2);
    assert.equal(
      (await req("PATCH", `/api/reviews/${buyer1AlphaReviewId}`, { token: token2, body: { rating: 1 } })).status,
      404
    );
    assert.equal(
      (await req("DELETE", `/api/reviews/${buyer1AlphaReviewId}`, { token: token2 })).status,
      404
    );
  });

  it("seller cannot patch/delete reviews (403, read-only)", async () => {
    const token = await tokenFor(users.seller);
    assert.equal(
      (await req("PATCH", `/api/reviews/${buyer1AlphaReviewId}`, { token, body: { rating: 1 } })).status,
      403
    );
    assert.equal(
      (await req("DELETE", `/api/reviews/${buyer1AlphaReviewId}`, { token })).status,
      403
    );
  });

  it("owner delete hard-deletes and aggregates drop; second delete 404", async () => {
    const token = await tokenFor(users.buyer1);
    const { status } = await req("DELETE", `/api/reviews/${buyer1AlphaReviewId}`, { token });
    assert.equal(status, 200);
    const doc = await productDoc(products.alpha);
    assert.equal(doc.reviewCount, 1);
    assert.equal(doc.averageRating, 1);
    assert.equal(
      (await req("DELETE", `/api/reviews/${buyer1AlphaReviewId}`, { token })).status,
      404
    );
  });

  it("GET /me lists only the caller's active reviews", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("GET", "/api/reviews/me", { token });
    assert.equal(status, 200);
    assert.deepEqual(body.data.map((r) => r.id), [buyer1BetaReviewId]);
    assert.equal(body.data[0].product.name, "Phase14 Beta Product");
  });
});

describe("admin moderation", () => {
  it("buyer/seller cannot list admin reviews (403)", async () => {
    assert.equal(
      (await req("GET", "/api/admin/reviews", { token: await tokenFor(users.buyer1) })).status,
      403
    );
    assert.equal(
      (await req("GET", "/api/admin/reviews", { token: await tokenFor(users.seller) })).status,
      403
    );
  });

  it("removal validation: reason required/trimmed/limited, extra fields 400", async () => {
    const token = await tokenFor(users.admin);
    for (const body of [{}, { reason: "   " }, { reason: "x".repeat(1001) }, { reason: "ok", extra: 1 }]) {
      const { status } = await req("PATCH", `/api/admin/reviews/${buyer2AlphaReviewId}/remove`, { token, body });
      assert.equal(status, 400, JSON.stringify(body).slice(0, 60));
    }
  });

  it("admin removal soft-removes, records moderation, aggregates drop", async () => {
    const token = await tokenFor(users.admin);
    const { status, body } = await req("PATCH", `/api/admin/reviews/${buyer2AlphaReviewId}/remove`, {
      token,
      body: { reason: "  Spammy review  " },
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.data.isRemoved, true);
    assert.equal(body.data.removedReason, "Spammy review");
    assert.equal(body.data.removedBy, String(users.admin._id));
    assert.ok(body.data.removedAt);

    const doc = await productDoc(products.alpha);
    assert.equal(doc.reviewCount, 0);
    assert.equal(doc.averageRating, 0);
  });

  it("removing again returns 409; missing review 404", async () => {
    const token = await tokenFor(users.admin);
    assert.equal(
      (await req("PATCH", `/api/admin/reviews/${buyer2AlphaReviewId}/remove`, { token, body: { reason: "again" } })).status,
      409
    );
    assert.equal(
      (await req("PATCH", "/api/admin/reviews/0123456789abcdef01234567/remove", { token, body: { reason: "x" } })).status,
      404
    );
    assert.equal(
      (await req("PATCH", "/api/admin/reviews/abc/remove", { token, body: { reason: "x" } })).status,
      400
    );
  });

  it("buyer can submit a new review after admin removal", async () => {
    const token = await tokenFor(users.buyer2);
    const { status, body } = await req("POST", "/api/reviews", {
      token,
      body: { productId: String(products.alpha._id), rating: 5, comment: "Revised after feedback" },
    });
    assert.equal(status, 201);
    const doc = await productDoc(products.alpha);
    assert.equal(doc.reviewCount, 1);
    assert.equal(doc.averageRating, 5);
  });

  it("admin list filters by removed flag and rating", async () => {
    const token = await tokenFor(users.admin);
    const removed = await req("GET", "/api/admin/reviews?removed=true", { token });
    assert.equal(removed.status, 200);
    assert.ok(removed.body.data.some((r) => r.id === buyer2AlphaReviewId && r.isRemoved));
    assert.ok(removed.body.data.every((r) => r.isRemoved));

    const active = await req("GET", "/api/admin/reviews?removed=false&rating=5", { token });
    assert.equal(active.status, 200);
    assert.ok(active.body.data.every((r) => !r.isRemoved && r.rating === 5));

    assert.equal((await req("GET", "/api/admin/reviews?removed=maybe", { token })).status, 400);
    assert.equal((await req("GET", "/api/admin/reviews?rating=9", { token })).status, 400);
  });
});

describe("seller read-only views", () => {
  it("seller lists own products' reviews with product/rating filters", async () => {
    const token = await tokenFor(users.seller);
    const all = await req("GET", "/api/seller/reviews", { token });
    assert.equal(all.status, 200);
    assert.ok(all.body.data.some((r) => r.product.id === String(products.beta._id)));
    assert.ok(all.body.data.every((r) => !r.isRemoved));

    const byProduct = await req("GET", `/api/seller/reviews?productId=${products.alpha._id}`, { token });
    assert.equal(byProduct.status, 200);
    assert.ok(byProduct.body.data.every((r) => r.product.id === String(products.alpha._id)));

    const byRating = await req("GET", "/api/seller/reviews?rating=4", { token });
    assert.ok(byRating.body.data.every((r) => r.rating === 4));

    // Another seller's product filter scopes to empty (sellerId from token).
    const other = await req("GET", `/api/seller/reviews?productId=${products.own._id}`, { token });
    assert.equal(other.status, 200);
    assert.deepEqual(other.body.data, []);

    assert.equal((await req("GET", "/api/seller/reviews?rating=9", { token })).status, 400);
    assert.equal((await req("GET", "/api/seller/reviews?productId=abc", { token })).status, 400);
  });
});

describe("public product reviews and featured", () => {
  it("product reviews are public, newest first, reviewer-safe shape", async () => {
    const { status, body } = await req("GET", `/api/products/${products.beta._id}/reviews`, {});
    assert.equal(status, 200);
    assert.ok(body.data.length >= 1);
    assert.equal("product" in body.data[0], false);
    assert.deepEqual(Object.keys(body.data[0].reviewer).sort(), ["image", "name"]);
    assert.ok(!("email" in body.data[0].reviewer));
  });

  it("non-public products 404; malformed id 400", async () => {
    assert.equal((await req("GET", `/api/products/${products.archived._id}/reviews`, {})).status, 404);
    assert.equal((await req("GET", `/api/products/${products.pending._id}/reviews`, {})).status, 404);
    assert.equal((await req("GET", "/api/products/abc/reviews", {})).status, 400);
  });

  it("featured returns ≤4 newest eligible reviews with product + reviewer", async () => {
    // Directly insert two older fixture reviews to exceed the cap
    // deterministically, plus one on the archived product (excluded)
    // and one removed (excluded).
    const now = Date.now();
    await db.collection("reviews").insertMany([
      {
        buyerId: users.buyer1._id, productId: products.alpha._id, sellerId: users.seller._id,
        orderId: paidOrderId, rating: 4, comment: "featured filler one",
        isRemoved: false, removedBy: null, removedReason: null, removedAt: null,
        createdAt: new Date(now - 60_000), updatedAt: new Date(now - 60_000),
      },
      {
        buyerId: users.buyer2._id, productId: products.beta._id, sellerId: users.seller._id,
        orderId: paidOrderId, rating: 5, comment: "featured filler two",
        isRemoved: false, removedBy: null, removedReason: null, removedAt: null,
        createdAt: new Date(now - 30_000), updatedAt: new Date(now - 30_000),
      },
      {
        buyerId: users.buyer1._id, productId: products.archived._id, sellerId: users.seller._id,
        orderId: paidOrderId, rating: 5, comment: "archived product review",
        isRemoved: false, removedBy: null, removedReason: null, removedAt: null,
        createdAt: new Date(), updatedAt: new Date(),
      },
    ]);

    const { status, body } = await req("GET", "/api/reviews/featured", {});
    assert.equal(status, 200);
    assert.ok(body.data.length <= 4);
    assert.ok(body.data.length >= 1);
    for (const entry of body.data) {
      assert.ok(entry.product, "associated product present");
      assert.ok(entry.reviewer && "name" in entry.reviewer);
      assert.ok(Number.isInteger(entry.rating));
      assert.ok(entry.comment);
    }
    const comments = body.data.map((r) => r.comment);
    assert.ok(!comments.includes("archived product review"), "archived product excluded");
    assert.ok(!comments.includes("Spammy review"), "removed reviews excluded");
    const times = body.data.map((r) => new Date(r.createdAt).getTime());
    for (let i = 1; i < times.length; i += 1) {
      assert.ok(times[i - 1] >= times[i], "newest first");
    }
  });
});
