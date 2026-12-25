import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import Stripe from "stripe";

// Integration tests for the Stripe webhook. Runs the real Express
// app in-process against the real (pixelmart) database. Payloads
// are genuinely signed with the Stripe SDK's test-header helper
// and verified by constructEvent on a real (offline) Stripe
// instance — no network and no real keys are involved. All
// fixtures are deleted in after().

const KID = "phase12c-test-key";
const WEBHOOK_SECRET = "whsec_phase12c_test_secret";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let dbModule;
let closeDB;
let users = {};
let orders = {};
let stripe;
let setStripeClientForTesting;
const sentEventIds = [];

const stamp = Date.now();
const emails = {
  buyer1: `phase12c.buyer1.${stamp}@example.com`,
  buyer2: `phase12c.buyer2.${stamp}@example.com`,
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

let eventCounter = 0;
function sessionObject(order, overrides = {}) {
  return {
    id: order.payment.sessionId,
    object: "checkout.session",
    mode: "payment",
    currency: "usd",
    amount_total: 5850,
    payment_status: "paid",
    status: "complete",
    payment_intent: "pi_test_default",
    metadata: {
      orderId: String(order._id),
      buyerId: String(users.buyer1._id),
    },
    ...overrides,
  };
}

function makeEvent(type, object) {
  eventCounter += 1;
  const event = {
    id: `evt_phase12c_${eventCounter}`,
    type,
    data: { object },
  };
  sentEventIds.push(event.id);
  return event;
}

async function sendSigned(eventOrRaw, { header } = {}) {
  const payload =
    typeof eventOrRaw === "string" ? eventOrRaw : JSON.stringify(eventOrRaw);
  const signature =
    header ??
    stripe.webhooks.generateTestHeaderString({
      payload,
      secret: WEBHOOK_SECRET,
    });
  const res = await fetch(base + "/api/stripe/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": signature,
    },
    body: payload,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data, payload, header: signature };
}

function makeOrder(buyer, { sessionId, status = "pending_payment", extra = {} }) {
  const now = new Date();
  return {
    buyerId: buyer._id,
    items: [
      {
        productId: new ObjectId(),
        sellerId: new ObjectId(),
        sellerName: "Phase12C Seller",
        name: "Phase12C Alpha",
        unitPrice: 29,
        regularPrice: 29,
        discountPrice: null,
      },
      {
        productId: new ObjectId(),
        sellerId: new ObjectId(),
        sellerName: "Phase12C Seller",
        name: "Phase12C Beta",
        unitPrice: 29.5,
        regularPrice: 49,
        discountPrice: 29.5,
      },
    ],
    totalAmount: 58.5,
    status,
    idempotencyKey: `seed-${sessionId}-${stamp}`,
    payment: {
      provider: "stripe",
      sessionId,
      sessionStatus: status === "paid" ? "complete" : "open",
      paymentIntentId: status === "paid" ? "pi_test_seed_paid" : null,
      paidAt: status === "paid" ? now : null,
      attemptCount: 1,
    },
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

async function freshOrder(order) {
  return db.collection("orders").findOne({ _id: order._id });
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
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;

  const app = (await import("../src/app.js")).default;
  dbModule = await import("../src/config/db.js");
  ({ closeDB } = dbModule);
  db = await dbModule.connectDB();

  const stripeModule = await import("../src/services/stripe.service.js");
  setStripeClientForTesting = stripeModule.setStripeClientForTesting;
  stripe = new Stripe("sk_test_phase12c_fake");
  setStripeClientForTesting(stripe);

  const now = new Date();
  const makeUser = (name, email, role = "buyer") => ({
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
    makeUser("Phase12C Buyer One", emails.buyer1),
    makeUser("Phase12C Buyer Two", emails.buyer2),
  ]);
  const byEmail = {};
  for (const id of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: id });
    byEmail[doc.email] = doc;
  }
  users = {
    buyer1: byEmail[emails.buyer1],
    buyer2: byEmail[emails.buyer2],
  };

  const docs = [
    makeOrder(users.buyer1, { sessionId: "cs_test_a" }),
    makeOrder(users.buyer1, { sessionId: "cs_test_b" }),
    makeOrder(users.buyer1, { sessionId: "cs_test_c" }),
    makeOrder(users.buyer1, { sessionId: "cs_test_new" }),
    makeOrder(users.buyer1, { sessionId: "cs_test_paid", status: "paid" }),
    makeOrder(users.buyer1, { sessionId: "cs_test_g" }),
  ];
  const insertedOrders = await db.collection("orders").insertMany(docs);
  const insertedList = [];
  for (const id of Object.values(insertedOrders.insertedIds)) {
    insertedList.push(await db.collection("orders").findOne({ _id: id }));
  }
  orders = {
    main: insertedList[0],
    mismatch: insertedList[1],
    failed: insertedList[2],
    stale: insertedList[3],
    alreadyPaid: insertedList[4],
    dbFailure: insertedList[5],
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    setStripeClientForTesting?.(undefined);
    const buyerIds = Object.values(users).map((u) => u._id);
    await db
      .collection("payment_events")
      .deleteMany({ _id: { $in: sentEventIds } });
    await db.collection("orders").deleteMany({ buyerId: { $in: buyerIds } });
    await db
      .collection("user")
      .deleteMany({ _id: { $in: buyerIds } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("signature verification", () => {
  it("missing signature header → 400", async () => {
    const res = await fetch(base + "/api/stripe/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "evt_unsigned", type: "test" }),
    });
    await res.text();
    assert.equal(res.status, 400);
  });

  it("tampered payload → 400 and order unchanged", async () => {
    const event = makeEvent(
      "checkout.session.completed",
      sessionObject(orders.mismatch)
    );
    const payload = JSON.stringify(event);
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: WEBHOOK_SECRET,
    });
    const tampered = payload.replace("cs_test_b", "cs_test_b_tampered");
    const res = await fetch(base + "/api/stripe/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": header,
      },
      body: tampered,
    });
    await res.text();
    assert.equal(res.status, 400);
    assert.equal((await freshOrder(orders.mismatch)).status, "pending_payment");
  });
});

describe("checkout.session.completed", () => {
  let mainPayload;
  let mainHeader;

  it("valid paid session marks the order paid with intent + paidAt", async () => {
    const event = makeEvent(
      "checkout.session.completed",
      sessionObject(orders.main, { payment_intent: "pi_test_main" })
    );
    const sent = await sendSigned(event);
    mainPayload = sent.payload;
    mainHeader = sent.header;
    assert.equal(sent.status, 200);
    assert.equal(sent.body.received, true);

    const doc = await freshOrder(orders.main);
    assert.equal(doc.status, "paid");
    assert.equal(doc.payment.paymentIntentId, "pi_test_main");
    assert.ok(doc.payment.paidAt);
    assert.equal(doc.payment.sessionStatus, "complete");
  });

  it("duplicate replay is acknowledged without repeating changes", async () => {
    const before = await freshOrder(orders.main);
    const replay = await sendSigned(mainPayload, { header: mainHeader });
    assert.equal(replay.status, 200);
    const after = await freshOrder(orders.main);
    assert.equal(after.status, "paid");
    assert.equal(
      new Date(after.payment.paidAt).getTime(),
      new Date(before.payment.paidAt).getTime()
    );
    const eventCount = await db
      .collection("payment_events")
      .countDocuments({ _id: JSON.parse(mainPayload).id });
    assert.equal(eventCount, 1);
  });

  it("amount mismatch never marks paid", async () => {
    const event = makeEvent(
      "checkout.session.completed",
      sessionObject(orders.mismatch, { amount_total: 9999 })
    );
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    assert.equal((await freshOrder(orders.mismatch)).status, "pending_payment");
  });

  it("currency mismatch never marks paid", async () => {
    const event = makeEvent(
      "checkout.session.completed",
      sessionObject(orders.mismatch, { currency: "eur" })
    );
    await sendSigned(event);
    assert.equal((await freshOrder(orders.mismatch)).status, "pending_payment");
  });

  it("buyer mismatch never marks paid", async () => {
    const event = makeEvent(
      "checkout.session.completed",
      sessionObject(orders.mismatch, {
        metadata: {
          orderId: String(orders.mismatch._id),
          buyerId: String(users.buyer2._id),
        },
      })
    );
    await sendSigned(event);
    assert.equal((await freshOrder(orders.mismatch)).status, "pending_payment");
  });

  it("unpaid completed session stays pending (session complete recorded)", async () => {
    const event = makeEvent(
      "checkout.session.completed",
      sessionObject(orders.mismatch, { payment_status: "unpaid" })
    );
    await sendSigned(event);
    const doc = await freshOrder(orders.mismatch);
    assert.equal(doc.status, "pending_payment");
    assert.equal(doc.payment.sessionStatus, "complete");
    assert.equal(doc.payment.paidAt, null);
  });

  it("stale session event does not affect the newer session", async () => {
    const event = makeEvent(
      "checkout.session.completed",
      sessionObject(orders.stale, { id: "cs_test_old" })
    );
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    const doc = await freshOrder(orders.stale);
    assert.equal(doc.status, "pending_payment");
    assert.equal(doc.payment.sessionId, "cs_test_new");
    assert.equal(doc.payment.paidAt, null);
  });

  it("already-paid order remains paid with original paidAt", async () => {
    const before = await freshOrder(orders.alreadyPaid);
    const event = makeEvent(
      "checkout.session.completed",
      sessionObject(orders.alreadyPaid, {
        payment_intent: "pi_test_other_attempt",
      })
    );
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    const doc = await freshOrder(orders.alreadyPaid);
    assert.equal(doc.status, "paid");
    assert.equal(doc.payment.paymentIntentId, "pi_test_seed_paid");
    assert.equal(
      new Date(doc.payment.paidAt).getTime(),
      new Date(before.payment.paidAt).getTime()
    );
  });
});

describe("expired and failed events", () => {
  it("expired session marks session expired and keeps order pending", async () => {
    const event = makeEvent(
      "checkout.session.expired",
      sessionObject(orders.failed, { status: "expired", payment_status: "unpaid" })
    );
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    const doc = await freshOrder(orders.failed);
    assert.equal(doc.status, "pending_payment");
    assert.equal(doc.payment.sessionStatus, "expired");
  });

  it("payment_intent.payment_failed records sanitized error, order stays pending", async () => {
    const event = makeEvent("payment_intent.payment_failed", {
      id: "pi_test_failed",
      object: "payment_intent",
      metadata: {
        orderId: String(orders.failed._id),
        buyerId: String(users.buyer1._id),
      },
      last_payment_error: {
        code: "card_declined",
        message: "Your card was declined.",
      },
    });
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    const doc = await freshOrder(orders.failed);
    assert.equal(doc.status, "pending_payment");
    assert.equal(doc.payment.lastPaymentError.code, "card_declined");
    assert.match(doc.payment.lastPaymentError.message, /declined/i);

    const token = await tokenFor(users.buyer1);
    const own = await req("GET", `/api/orders/${orders.failed._id}`, { token });
    assert.equal(own.status, 200);
    assert.equal(own.body.data.payment.lastPaymentError.code, "card_declined");
  });

  it("unknown event types are safely ignored (200, recorded)", async () => {
    const event = makeEvent("some.future.event", { id: "obj_1" });
    const { status, body } = await sendSigned(event);
    assert.equal(status, 200);
    assert.equal(body.received, true);
    const recorded = await db
      .collection("payment_events")
      .findOne({ _id: event.id });
    assert.ok(recorded);
  });
});

describe("database failure handling", () => {
  // Phase 15L-E.2: the app-level middleware lazily (re)connects on
  // the first request after a drop, so closing the client no
  // longer simulates an outage — the webhook self-heals and
  // processes the event. A genuinely unreachable database still
  // fails the webhook with 500 (so Stripe retries), covered by
  // db-init-failure.integration.test.js.
  it("reconnects after a dropped connection and processes the event", async () => {
    const event = makeEvent(
      "checkout.session.completed",
      sessionObject(orders.dbFailure)
    );
    const payload = JSON.stringify(event);
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: WEBHOOK_SECRET,
    });

    await closeDB();
    try {
      const res = await fetch(base + "/api/stripe/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": header,
        },
        body: payload,
      });
      await res.text();
      assert.equal(res.status, 200);
    } finally {
      db = await dbModule.connectDB();
    }

    const doc = await freshOrder(orders.dbFailure);
    assert.equal(doc.status, "paid");
  });
});
