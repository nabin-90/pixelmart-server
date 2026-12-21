import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for checkout + buyer orders. Runs the real
// Express app in-process against the real (pixelmart) database with
// a local test JWKS server and disposable DB users/products/carts/
// orders, all deleted in after(). Checkout must never mark an
// order paid — payment is a later phase.

const KID = "phase11-checkout-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let users = {};
let products = {};

const stamp = Date.now();
const emails = {
  buyer1: `phase11co.buyer1.${stamp}@example.com`,
  buyer2: `phase11co.buyer2.${stamp}@example.com`,
  seller: `phase11co.seller.${stamp}@example.com`,
  toggleSeller: `phase11co.toggle.${stamp}@example.com`,
  admin: `phase11co.admin.${stamp}@example.com`,
  blockedBuyer: `phase11co.blocked.${stamp}@example.com`,
};

let firstOrderId;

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

function makeProduct(seller, name, overrides = {}) {
  const createdAt = new Date();
  return {
    name,
    slug: `phase11co-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${stamp}`,
    shortDescription: `${name} short`,
    description: `${name} full description`,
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
    totalSales: 0,
    sellerId: seller._id,
    sellerName: seller.name,
    status: "approved",
    rejectionReason: null,
    archivedAt: null,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

async function addToCart(token, product) {
  const { status } = await req("POST", "/api/cart/items", {
    token,
    body: { productId: String(product._id) },
  });
  assert.equal(status, 201);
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
    makeUser("Phase11CO Buyer One", emails.buyer1, "buyer"),
    makeUser("Phase11CO Buyer Two", emails.buyer2, "buyer"),
    makeUser("Phase11CO Seller", emails.seller, "seller"),
    makeUser("Phase11CO Toggle Seller", emails.toggleSeller, "seller"),
    makeUser("Phase11CO Admin", emails.admin, "admin"),
    makeUser("Phase11CO Blocked Buyer", emails.blockedBuyer, "buyer", {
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
    seller: byEmail[emails.seller],
    toggleSeller: byEmail[emails.toggleSeller],
    admin: byEmail[emails.admin],
    blockedBuyer: byEmail[emails.blockedBuyer],
  };

  const docs = [
    makeProduct(users.seller, "Phase11CO Alpha"),
    makeProduct(users.seller, "Phase11CO Beta", {
      regularPrice: 49,
      discountPrice: 29.5,
      finalPrice: 29.5,
    }),
    makeProduct(users.toggleSeller, "Phase11CO Toggle", {
      regularPrice: 10,
      finalPrice: 10,
    }),
  ];
  const insertedProducts = await db.collection("products").insertMany(docs);
  const byName = {};
  for (const id of Object.values(insertedProducts.insertedIds)) {
    const doc = await db.collection("products").findOne({ _id: id });
    byName[doc.name] = doc;
  }
  products = {
    alpha: byName["Phase11CO Alpha"],
    beta: byName["Phase11CO Beta"],
    toggle: byName["Phase11CO Toggle"],
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    const buyerIds = [users.buyer1._id, users.buyer2._id, users.blockedBuyer._id];
    await db.collection("orders").deleteMany({ buyerId: { $in: buyerIds } });
    await db.collection("carts").deleteMany({ buyerId: { $in: buyerIds } });
    await db
      .collection("products")
      .deleteMany({ slug: new RegExp(`^phase11co-.*-${stamp}$`) });
    await db
      .collection("user")
      .deleteMany({ _id: { $in: Object.values(users).map((u) => u._id) } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("checkout authorization and validation", () => {
  it("anonymous 401; seller/admin/blocked 403", async () => {
    const key = "checkout-key-auth1";
    assert.equal(
      (await req("POST", "/api/checkout", { body: { idempotencyKey: key } })).status,
      401
    );
    assert.equal(
      (
        await req("POST", "/api/checkout", {
          token: await tokenFor(users.seller),
          body: { idempotencyKey: key },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await req("POST", "/api/checkout", {
          token: await tokenFor(users.admin),
          body: { idempotencyKey: key },
        })
      ).status,
      403
    );
    const blocked = await req("POST", "/api/checkout", {
      token: await tokenFor(users.blockedBuyer),
      body: { idempotencyKey: key },
    });
    assert.equal(blocked.status, 403);
    assert.match(blocked.body.message, /blocked/i);
  });

  it("rejects extra fields and invalid idempotency keys with 400", async () => {
    const token = await tokenFor(users.buyer1);
    for (const body of [
      {},
      { idempotencyKey: "abc" },
      { idempotencyKey: "k".repeat(129) },
      { idempotencyKey: 12345678 },
      { idempotencyKey: "checkout-key-x1", totalAmount: 0 },
      { idempotencyKey: "checkout-key-x1", buyerId: String(users.buyer2._id) },
    ]) {
      const { status } = await req("POST", "/api/checkout", { token, body });
      assert.equal(status, 400, JSON.stringify(body).slice(0, 70));
    }
  });

  it("empty cart checkout is 400", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("POST", "/api/checkout", {
      token,
      body: { idempotencyKey: "checkout-key-empty" },
    });
    assert.equal(status, 400);
    assert.match(body.message, /empty/i);
  });
});

describe("successful checkout", () => {
  it("creates pending_payment order with server snapshots and clears the cart", async () => {
    const token = await tokenFor(users.buyer1);
    await addToCart(token, products.alpha);
    await addToCart(token, products.beta);

    const { status, body } = await req("POST", "/api/checkout", {
      token,
      body: { idempotencyKey: "checkout-key-0001" },
    });
    assert.equal(status, 201);
    assert.equal(body.data.status, "pending_payment");
    assert.notEqual(body.data.status, "paid");
    assert.equal(body.data.totalAmount, 58.5);
    assert.equal(body.data.buyerId, String(users.buyer1._id));
    assert.equal(body.data.idempotencyKey, "checkout-key-0001");

    const betaItem = body.data.items.find(
      (i) => i.productId === String(products.beta._id)
    );
    assert.equal(betaItem.unitPrice, 29.5);
    assert.equal(betaItem.regularPrice, 49);
    assert.equal(betaItem.discountPrice, 29.5);
    assert.equal(betaItem.sellerId, String(users.seller._id));
    assert.equal(betaItem.sellerName, "Phase11CO Seller");
    firstOrderId = body.data.id;

    const cart = await req("GET", "/api/cart", { token });
    assert.equal(cart.body.data.itemCount, 0);
    assert.equal(cart.body.data.totalAmount, 0);
  });

  it("same-key retry returns the existing order without duplicating", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("POST", "/api/checkout", {
      token,
      body: { idempotencyKey: "checkout-key-0001" },
    });
    assert.equal(status, 200);
    assert.equal(body.data.id, firstOrderId);

    const count = await db
      .collection("orders")
      .countDocuments({
        buyerId: users.buyer1._id,
        idempotencyKey: "checkout-key-0001",
      });
    assert.equal(count, 1);
  });

  it("different key on the now-empty cart is 400", async () => {
    const token = await tokenFor(users.buyer1);
    const { status } = await req("POST", "/api/checkout", {
      token,
      body: { idempotencyKey: "checkout-key-0002" },
    });
    assert.equal(status, 400);
  });
});

describe("buyer order reads", () => {
  it("lists own orders (all pending_payment, never paid)", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("GET", "/api/orders", { token });
    assert.equal(status, 200);
    assert.ok(body.data.some((o) => o.id === firstOrderId));
    assert.ok(body.data.every((o) => o.status === "pending_payment"));
    assert.ok(body.data.every((o) => o.buyerId === String(users.buyer1._id)));
  });

  it("own order detail 200; other buyer 404; malformed 400; missing 404", async () => {
    const token1 = await tokenFor(users.buyer1);
    const own = await req("GET", `/api/orders/${firstOrderId}`, { token: token1 });
    assert.equal(own.status, 200);
    assert.equal(own.body.data.id, firstOrderId);

    const token2 = await tokenFor(users.buyer2);
    assert.equal(
      (await req("GET", `/api/orders/${firstOrderId}`, { token: token2 })).status,
      404
    );
    assert.equal(
      (await req("GET", "/api/orders/abc", { token: token1 })).status,
      400
    );
    assert.equal(
      (await req("GET", "/api/orders/0123456789abcdef01234567", { token: token1 })).status,
      404
    );
    assert.equal(
      (await req("GET", "/api/orders", { token: await tokenFor(users.seller) })).status,
      403
    );
  });
});

describe("price snapshot at checkout", () => {
  it("uses current server prices, not prices from cart-add time", async () => {
    const token = await tokenFor(users.buyer2);
    await addToCart(token, products.alpha); // finalPrice 29 at add time
    await db
      .collection("products")
      .updateOne(
        { _id: products.alpha._id },
        { $set: { finalPrice: 15 } }
      );

    const { status, body } = await req("POST", "/api/checkout", {
      token,
      body: { idempotencyKey: "checkout-key-price" },
    });
    assert.equal(status, 201);
    assert.equal(body.data.totalAmount, 15);
    assert.equal(body.data.items[0].unitPrice, 15);

    // Restore for later tests that add alpha again.
    await db
      .collection("products")
      .updateOne(
        { _id: products.alpha._id },
        { $set: { finalPrice: 29 } }
      );
  });
});

describe("concurrent duplicate checkout", () => {
  it("parallel same-key checkouts create exactly one order", async () => {
    const token = await tokenFor(users.buyer1);
    await addToCart(token, products.alpha);

    const results = await Promise.all([
      req("POST", "/api/checkout", {
        token,
        body: { idempotencyKey: "checkout-key-conc1" },
      }),
      req("POST", "/api/checkout", {
        token,
        body: { idempotencyKey: "checkout-key-conc1" },
      }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 201]);
    assert.equal(results[0].body.data.id, results[1].body.data.id);

    const count = await db
      .collection("orders")
      .countDocuments({
        buyerId: users.buyer1._id,
        idempotencyKey: "checkout-key-conc1",
      });
    assert.equal(count, 1);

    const cart = await req("GET", "/api/cart", { token });
    assert.equal(cart.body.data.itemCount, 0);
  });
});

describe("unavailable-item abort", () => {
  it("unavailable product aborts checkout with 409 and leaves the cart intact", async () => {
    const token = await tokenFor(users.buyer1);
    await addToCart(token, products.beta);

    await db
      .collection("products")
      .updateOne(
        { _id: products.beta._id },
        { $set: { status: "pending" } }
      );

    const { status } = await req("POST", "/api/checkout", {
      token,
      body: { idempotencyKey: "checkout-key-abort" },
    });
    assert.equal(status, 409);

    const cart = await req("GET", "/api/cart", { token });
    assert.equal(cart.body.data.itemCount, 1);
    assert.equal(cart.body.data.items[0].available, false);

    const ordersWithKey = await db
      .collection("orders")
      .countDocuments({
        buyerId: users.buyer1._id,
        idempotencyKey: "checkout-key-abort",
      });
    assert.equal(ordersWithKey, 0);

    // Restoring availability lets the same key succeed (key not burned).
    await db
      .collection("products")
      .updateOne(
        { _id: products.beta._id },
        { $set: { status: "approved" } }
      );
    const retry = await req("POST", "/api/checkout", {
      token,
      body: { idempotencyKey: "checkout-key-abort" },
    });
    assert.equal(retry.status, 201);
    assert.equal(retry.body.data.totalAmount, 29.5);
  });

  it("blocked seller at checkout aborts with 409 and cart intact", async () => {
    const token = await tokenFor(users.buyer2);
    await addToCart(token, products.toggle);

    await db
      .collection("user")
      .updateOne(
        { _id: users.toggleSeller._id },
        { $set: { status: "blocked" } }
      );

    const { status } = await req("POST", "/api/checkout", {
      token,
      body: { idempotencyKey: "checkout-key-toggl" },
    });
    assert.equal(status, 409);

    const cart = await req("GET", "/api/cart", { token });
    assert.equal(cart.body.data.itemCount, 1);
    assert.equal(cart.body.data.items[0].available, false);
  });
});
