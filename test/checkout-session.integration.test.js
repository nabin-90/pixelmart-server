import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for Stripe Checkout Session creation. Runs the
// real Express app in-process against the real (pixelmart) database
// with a local test JWKS server and an injected FAKE Stripe client
// (no network, no real keys). Orders are inserted directly with
// server-style snapshots; all fixtures are deleted in after().

const KID = "phase12-test-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let users = {};
let orders = {};
let fakeStripe;
let setStripeClientForTesting;

const stamp = Date.now();
const emails = {
  buyer1: `phase12.buyer1.${stamp}@example.com`,
  buyer2: `phase12.buyer2.${stamp}@example.com`,
  seller: `phase12.seller.${stamp}@example.com`,
  admin: `phase12.admin.${stamp}@example.com`,
};

function makeFakeStripe() {
  const sessions = new Map();
  const createCalls = [];
  let counter = 0;
  return {
    createCalls,
    sessions,
    checkout: {
      sessions: {
        create: async (params, options) => {
          createCalls.push({ params, options });
          counter += 1;
          const session = {
            id: `cs_test_fake_${counter}`,
            status: "open",
            url: `https://checkout.stripe.com/pay/cs_test_fake_${counter}`,
          };
          sessions.set(session.id, session);
          return session;
        },
        retrieve: async (id) => {
          const session = sessions.get(id);
          if (!session) throw new Error(`No such session: ${id}`);
          return session;
        },
      },
    },
  };
}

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

function makeOrder(buyer, extra = {}) {
  const now = new Date();
  return {
    buyerId: buyer._id,
    items: [
      {
        productId: new ObjectId(),
        sellerId: new ObjectId(),
        sellerName: "Phase12 Seller",
        name: "Phase12 Alpha",
        unitPrice: 29,
        regularPrice: 29,
        discountPrice: null,
      },
      {
        productId: new ObjectId(),
        sellerId: new ObjectId(),
        sellerName: "Phase12 Seller",
        name: "Phase12 Beta",
        unitPrice: 29.5,
        regularPrice: 49,
        discountPrice: 29.5,
      },
    ],
    totalAmount: 58.5,
    status: "pending_payment",
    idempotencyKey: `seed-${stamp}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: now,
    updatedAt: now,
    ...extra,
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

  const stripeModule = await import("../src/services/stripe.service.js");
  setStripeClientForTesting = stripeModule.setStripeClientForTesting;
  fakeStripe = makeFakeStripe();
  setStripeClientForTesting(fakeStripe);

  const now = new Date();
  const makeUser = (name, email, role) => ({
    name,
    email,
    emailVerified: false,
    image: "https://example.com/avatar.jpg",
    bio: `${name} bio`,
    role,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase12 Buyer One", emails.buyer1, "buyer"),
    makeUser("Phase12 Buyer Two", emails.buyer2, "buyer"),
    makeUser("Phase12 Seller", emails.seller, "seller"),
    makeUser("Phase12 Admin", emails.admin, "admin"),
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
    admin: byEmail[emails.admin],
  };

  fakeStripe.sessions.set("cs_test_open1", {
    id: "cs_test_open1",
    status: "open",
    url: "https://checkout.stripe.com/pay/cs_test_open1",
  });
  fakeStripe.sessions.set("cs_test_expired1", {
    id: "cs_test_expired1",
    status: "expired",
    url: "https://checkout.stripe.com/pay/cs_test_expired1",
  });

  const orderDocs = [
    makeOrder(users.buyer1),
    makeOrder(users.buyer1, {
      status: "paid",
      payment: {
        provider: "stripe",
        sessionId: "cs_test_paidold",
        sessionStatus: "complete",
        paymentIntentId: "pi_test_paidold",
        paidAt: now,
        attemptCount: 1,
      },
    }),
    makeOrder(users.buyer1, {
      idempotencyKey: `seed-open-${stamp}`,
      payment: {
        provider: "stripe",
        sessionId: "cs_test_open1",
        sessionStatus: "open",
        paymentIntentId: null,
        paidAt: null,
        attemptCount: 1,
      },
    }),
    makeOrder(users.buyer1, {
      idempotencyKey: `seed-expired-${stamp}`,
      payment: {
        provider: "stripe",
        sessionId: "cs_test_expired1",
        sessionStatus: "expired",
        paymentIntentId: null,
        paidAt: null,
        attemptCount: 2,
      },
    }),
    makeOrder(users.buyer1, { idempotencyKey: `seed-conc-${stamp}` }),
  ];
  const insertedOrders = await db
    .collection("orders")
    .insertMany(orderDocs);
  const insertedList = [];
  for (const id of Object.values(insertedOrders.insertedIds)) {
    insertedList.push(await db.collection("orders").findOne({ _id: id }));
  }
  orders = {
    pending: insertedList[0],
    paid: insertedList[1],
    open: insertedList[2],
    expired: insertedList[3],
    concurrent: insertedList[4],
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    setStripeClientForTesting?.(undefined);
    await db
      .collection("orders")
      .deleteMany({ buyerId: { $in: Object.values(users).map((u) => u._id) } });
    await db
      .collection("user")
      .deleteMany({ _id: { $in: Object.values(users).map((u) => u._id) } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("checkout-session authorization", () => {
  it("anonymous 401; seller/admin 403", async () => {
    const path = `/api/orders/${orders.pending._id}/checkout-session`;
    assert.equal((await req("POST", path, { body: {} })).status, 401);
    assert.equal(
      (await req("POST", path, { token: await tokenFor(users.seller), body: {} })).status,
      403
    );
    assert.equal(
      (await req("POST", path, { token: await tokenFor(users.admin), body: {} })).status,
      403
    );
  });

  it("another buyer's order is 404; malformed 400; missing 404", async () => {
    const otherToken = await tokenFor(users.buyer2);
    const other = await req(
      "POST",
      `/api/orders/${orders.pending._id}/checkout-session`,
      { token: otherToken, body: {} }
    );
    assert.equal(other.status, 404);

    const token = await tokenFor(users.buyer1);
    assert.equal(
      (await req("POST", "/api/orders/abc/checkout-session", { token, body: {} })).status,
      400
    );
    assert.equal(
      (
        await req("POST", "/api/orders/0123456789abcdef01234567/checkout-session", {
          token,
          body: {},
        })
      ).status,
      404
    );
  });

  it("unconfigured Stripe returns 503", async () => {
    setStripeClientForTesting(null);
    try {
      const token = await tokenFor(users.buyer1);
      const { status, body } = await req(
        "POST",
        `/api/orders/${orders.pending._id}/checkout-session`,
        { token, body: {} }
      );
      assert.equal(status, 503);
      // 5xx messages are masked by the global error handler by design.
      assert.equal(body.success, false);
    } finally {
      setStripeClientForTesting(fakeStripe);
    }
  });
});

describe("session creation from snapshots", () => {
  it("creates a USD session from snapshot prices with order/buyer metadata", async () => {
    const token = await tokenFor(users.buyer1);
    const beforeCalls = fakeStripe.createCalls.length;
    const { status, body } = await req(
      "POST",
      `/api/orders/${orders.pending._id}/checkout-session`,
      { token, body: {} }
    );
    assert.equal(status, 200);
    assert.ok(body.data.url.startsWith("https://checkout.stripe.com/pay/"));
    assert.equal(body.data.order.status, "pending_payment");
    assert.deepEqual(Object.keys(body.data.order.payment).sort(), [
      "lastPaymentError",
      "paidAt",
      "provider",
      "sessionStatus",
    ]);
    assert.equal(body.data.order.payment.sessionStatus, "open");
    assert.equal("sessionId" in body.data.order.payment, false);
    assert.equal("paymentIntentId" in body.data.order.payment, false);

    assert.equal(fakeStripe.createCalls.length, beforeCalls + 1);
    const call = fakeStripe.createCalls[beforeCalls];
    assert.equal(call.params.mode, "payment");
    assert.deepEqual(
      call.params.line_items.map((li) => li.price_data.unit_amount),
      [2900, 2950]
    );
    assert.ok(call.params.line_items.every((li) => li.price_data.currency === "usd"));
    assert.ok(call.params.line_items.every((li) => li.quantity === 1));
    assert.equal(call.params.metadata.orderId, String(orders.pending._id));
    assert.equal(call.params.metadata.buyerId, String(users.buyer1._id));
    assert.ok(call.params.success_url.includes(String(orders.pending._id)));
    assert.ok(call.params.success_url.includes("{CHECKOUT_SESSION_ID}"));
    assert.ok(call.options.idempotencyKey.includes(String(orders.pending._id)));

    const stored = await db
      .collection("orders")
      .findOne({ _id: orders.pending._id });
    assert.equal(stored.payment.sessionId, String(body.data.url.split("/pay/")[1]));
    assert.equal(stored.status, "pending_payment");
  });

  it("reuses an existing open session without calling Stripe create", async () => {
    const token = await tokenFor(users.buyer1);
    const beforeCalls = fakeStripe.createCalls.length;
    const { status, body } = await req(
      "POST",
      `/api/orders/${orders.open._id}/checkout-session`,
      { token, body: {} }
    );
    assert.equal(status, 200);
    assert.equal(body.data.url, "https://checkout.stripe.com/pay/cs_test_open1");
    assert.equal(fakeStripe.createCalls.length, beforeCalls);
  });

  it("creates a new session after the previous one expired", async () => {
    const token = await tokenFor(users.buyer1);
    const beforeCalls = fakeStripe.createCalls.length;
    const { status, body } = await req(
      "POST",
      `/api/orders/${orders.expired._id}/checkout-session`,
      { token, body: {} }
    );
    assert.equal(status, 200);
    assert.equal(fakeStripe.createCalls.length, beforeCalls + 1);
    assert.notEqual(body.data.url, "https://checkout.stripe.com/pay/cs_test_expired1");
    const stored = await db
      .collection("orders")
      .findOne({ _id: orders.expired._id });
    assert.notEqual(stored.payment.sessionId, "cs_test_expired1");
    assert.equal(stored.payment.attemptCount, 3);
  });

  it("paid orders short-circuit with url null and no Stripe call", async () => {
    const token = await tokenFor(users.buyer1);
    const beforeCalls = fakeStripe.createCalls.length;
    const { status, body } = await req(
      "POST",
      `/api/orders/${orders.paid._id}/checkout-session`,
      { token, body: {} }
    );
    assert.equal(status, 200);
    assert.equal(body.data.url, null);
    assert.equal(body.data.order.status, "paid");
    assert.equal(fakeStripe.createCalls.length, beforeCalls);
  });

  it("concurrent creates for one order produce exactly one Stripe session", async () => {
    const token = await tokenFor(users.buyer1);
    const beforeCalls = fakeStripe.createCalls.length;
    const results = await Promise.all([
      req("POST", `/api/orders/${orders.concurrent._id}/checkout-session`, {
        token,
        body: {},
      }),
      req("POST", `/api/orders/${orders.concurrent._id}/checkout-session`, {
        token,
        body: {},
      }),
    ]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    assert.equal(results[0].body.data.url, results[1].body.data.url);
    assert.equal(fakeStripe.createCalls.length, beforeCalls + 1);
  });
});
