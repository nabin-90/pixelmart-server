import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";
import Stripe from "stripe";

// Integration tests for the product totalSales counter (Phase 15B).
// Runs the real Express app in-process; webhook payloads are
// genuinely signed with the Stripe SDK test-header helper. All
// fixtures are disposable and deleted in after(). The one global
// side effect to avoid: reconciliation recomputes counters for
// every product, so the pre-existing product's prior totalSales is
// captured and restored in after().

const WEBHOOK_SECRET = "whsec_phase15b_test_secret";

let appServer;
let base;
let db;
let closeDB;
let reconcileProductTotalSales;
let stripe;
let orders = {};
let products = {};
let buyerId;
let savedRealProductSales = null;
const sentEventIds = [];

const stamp = Date.now();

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
  return { status: res.status, body: data };
}

let eventCounter = 0;
function makeEvent(type, object) {
  eventCounter += 1;
  const event = { id: `evt_phase15b_${eventCounter}`, type, data: { object } };
  sentEventIds.push(event.id);
  return event;
}

function sessionObject(order, overrides = {}) {
  return {
    id: order.payment.sessionId,
    object: "checkout.session",
    mode: "payment",
    currency: "usd",
    amount_total: Math.round(order.totalAmount * 100),
    payment_status: "paid",
    status: "complete",
    payment_intent: `pi_phase15b_${order.payment.sessionId}`,
    metadata: { orderId: String(order._id), buyerId: String(order.buyerId) },
    ...overrides,
  };
}

async function productSales(productId) {
  const doc = await db.collection("products").findOne({ _id: productId });
  return doc?.totalSales ?? null;
}

function makeOrder(buyer, items, { sessionId, status = "pending_payment", totalAmount }) {
  const now = new Date();
  return {
    buyerId: buyer,
    items: items.map((item) => ({
      productId: item.productId,
      sellerId: new ObjectId(),
      sellerName: "Phase15B Seller",
      name: item.name,
      unitPrice: 29,
      regularPrice: 29,
      discountPrice: null,
      ...(item.quantity ? { quantity: item.quantity } : {}),
    })),
    totalAmount,
    status,
    idempotencyKey: `seed-15b-${sessionId}-${stamp}`,
    payment: {
      provider: "stripe",
      sessionId,
      sessionStatus: status === "paid" ? "complete" : "open",
      paymentIntentId: status === "paid" ? `pi_seed_${sessionId}` : null,
      paidAt: status === "paid" ? now : null,
      attemptCount: 1,
    },
    createdAt: now,
    updatedAt: now,
  };
}

before(async () => {
  process.env.BETTER_AUTH_URL = "http://127.0.0.1:9";
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;

  const app = (await import("../src/app.js")).default;
  const dbModule = await import("../src/config/db.js");
  ({ closeDB } = dbModule);
  db = await dbModule.connectDB();
  ({ reconcileProductTotalSales } = await import("../src/services/product.service.js"));

  const stripeModule = await import("../src/services/stripe.service.js");
  stripe = new Stripe("sk_test_phase15b_fake");
  stripeModule.setStripeClientForTesting(stripe);

  const now = new Date();
  const buyer = {
    name: "Phase15B Buyer",
    email: `phase15b.buyer.${stamp}@example.com`,
    emailVerified: false,
    image: "https://example.com/avatar.jpg",
    role: "buyer",
    status: "active",
    createdAt: now,
    updatedAt: now,
  };
  const { insertedId } = await db.collection("user").insertOne(buyer);
  buyerId = insertedId;

  const makeProduct = (name, slug, status, totalSales) => ({
    name,
    slug: `phase15b-${slug}-${stamp}`,
    shortDescription: "Sales counter test product",
    description: "Sales counter test product",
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
    totalSales,
    sellerId: new ObjectId(),
    sellerName: "Phase15B Seller",
    status,
    rejectionReason: null,
    archivedAt: status === "archived" ? now : null,
    digitalFile: { fileId: new ObjectId(), originalName: "f.zip", mimeType: "application/zip", sizeBytes: 10, uploadedAt: now },
    createdAt: now,
    updatedAt: now,
  });
  const insertedProducts = await db.collection("products").insertMany([
    makeProduct("Phase15B Alpha", "alpha", "approved", 2),
    makeProduct("Phase15B Beta", "beta", "approved", 0),
    makeProduct("Phase15B Archived", "archived", "archived", 3),
  ]);
  const bySlug = {};
  for (const id of Object.values(insertedProducts.insertedIds)) {
    const doc = await db.collection("products").findOne({ _id: id });
    bySlug[doc.slug] = doc;
  }
  products = {
    alpha: bySlug[`phase15b-alpha-${stamp}`],
    beta: bySlug[`phase15b-beta-${stamp}`],
    archived: bySlug[`phase15b-archived-${stamp}`],
  };

  const docs = [
    makeOrder(buyerId, [
      { productId: products.alpha._id, name: "Phase15B Alpha" },
      { productId: products.beta._id, name: "Phase15B Beta" },
    ], { sessionId: "cs_15b_main", totalAmount: 58 }),
    makeOrder(buyerId, [
      { productId: products.archived._id, name: "Phase15B Archived" },
    ], { sessionId: "cs_15b_arch", totalAmount: 29 }),
    makeOrder(buyerId, [
      { productId: products.alpha._id, name: "Phase15B Alpha" },
    ], { sessionId: "cs_15b_mismatch", totalAmount: 29 }),
    makeOrder(buyerId, [
      { productId: products.beta._id, name: "Phase15B Beta" },
    ], { sessionId: "cs_15b_exp", totalAmount: 29 }),
    makeOrder(buyerId, [
      { productId: products.beta._id, name: "Phase15B Beta" },
    ], { sessionId: "cs_15b_fail", totalAmount: 29 }),
    makeOrder(buyerId, [
      { productId: products.alpha._id, name: "Phase15B Alpha" },
    ], { sessionId: "cs_15b_paid", status: "paid", totalAmount: 29 }),
  ];
  const insertedOrders = await db.collection("orders").insertMany(docs);
  const ids = Object.values(insertedOrders.insertedIds);
  const fetched = [];
  for (const id of ids) fetched.push(await db.collection("orders").findOne({ _id: id }));
  const bySession = {};
  for (const doc of fetched) bySession[doc.payment.sessionId] = doc;
  orders = {
    main: bySession.cs_15b_main,
    archived: bySession.cs_15b_arch,
    mismatch: bySession.cs_15b_mismatch,
    expired: bySession.cs_15b_exp,
    failed: bySession.cs_15b_fail,
    alreadyPaid: bySession.cs_15b_paid,
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    await db.collection("payment_events").deleteMany({ _id: { $in: sentEventIds } });
    await db.collection("orders").deleteMany({ buyerId });
    await db.collection("products").deleteMany({
      _id: { $in: [products.alpha._id, products.beta._id, products.archived._id] },
    });
    await db.collection("user").deleteOne({ _id: buyerId });
    // Restore any pre-existing product whose counter reconciliation
    // recomputed, so the shared live DB is left exactly as found.
    if (savedRealProductSales) {
      for (const entry of savedRealProductSales) {
        await db.collection("products").updateOne(
          { _id: entry.id },
          { $set: { totalSales: entry.totalSales } }
        );
      }
    }
  } finally {
    appServer?.close();
    await closeDB?.();
  }
});

describe("webhook totalSales increments", () => {
  it("valid completed payment increments each purchased product once", async () => {
    const event = makeEvent("checkout.session.completed", sessionObject(orders.main));
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    assert.equal(await productSales(products.alpha._id), 3);
    assert.equal(await productSales(products.beta._id), 1);
    const order = await db.collection("orders").findOne({ _id: orders.main._id });
    assert.equal(order.status, "paid");
  });

  it("duplicate replay of the same event does not increment again", async () => {
    // Re-send the exact first event payload (same event id).
    const replay = { id: "evt_phase15b_1", type: "checkout.session.completed", data: { object: sessionObject(orders.main) } };
    const { status } = await sendSigned(replay);
    assert.equal(status, 200);
    assert.equal(await productSales(products.alpha._id), 3);
    assert.equal(await productSales(products.beta._id), 1);
  });

  it("a new event for the already-paid order does not increment again", async () => {
    const event = makeEvent("checkout.session.completed", sessionObject(orders.main));
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    assert.equal(await productSales(products.alpha._id), 3);
    assert.equal(await productSales(products.beta._id), 1);

    // Pre-seeded paid order: a valid completed event must not count.
    const paidEvent = makeEvent("checkout.session.completed", sessionObject(orders.alreadyPaid));
    await sendSigned(paidEvent);
    assert.equal(await productSales(products.alpha._id), 3);
  });

  it("amount mismatch does not increment and order stays pending", async () => {
    const event = makeEvent(
      "checkout.session.completed",
      sessionObject(orders.mismatch, { amount_total: 9999 })
    );
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    assert.equal(await productSales(products.alpha._id), 3);
    const order = await db.collection("orders").findOne({ _id: orders.mismatch._id });
    assert.equal(order.status, "pending_payment");
  });

  it("invalid signature does not increment", async () => {
    const raw = JSON.stringify(
      makeEvent("checkout.session.completed", sessionObject(orders.mismatch))
    );
    const { status } = await sendSigned(raw, { header: "t=1,v1=deadbeef" });
    assert.equal(status, 400);
    assert.equal(await productSales(products.alpha._id), 3);
  });

  it("expired session does not increment", async () => {
    const event = makeEvent("checkout.session.expired", sessionObject(orders.expired));
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    assert.equal(await productSales(products.beta._id), 1);
    const order = await db.collection("orders").findOne({ _id: orders.expired._id });
    assert.equal(order.status, "pending_payment");
  });

  it("failed payment does not increment", async () => {
    const now = new Date();
    await db.collection("orders").updateOne(
      { _id: orders.failed._id },
      { $set: { "payment.paymentIntentId": "pi_phase15b_cs_15b_fail" } }
    );
    const event = makeEvent("payment_intent.payment_failed", {
      id: "pi_phase15b_cs_15b_fail",
      object: "payment_intent",
      last_payment_error: { code: "card_declined", message: "Your card was declined." },
      metadata: { orderId: String(orders.failed._id) },
      created: Math.floor(now.getTime() / 1000),
    });
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    assert.equal(await productSales(products.beta._id), 1);
    const order = await db.collection("orders").findOne({ _id: orders.failed._id });
    assert.equal(order.status, "pending_payment");
  });

  it("archived product in a paid order still counts as a sale", async () => {
    const event = makeEvent("checkout.session.completed", sessionObject(orders.archived));
    const { status } = await sendSigned(event);
    assert.equal(status, 200);
    assert.equal(await productSales(products.archived._id), 4);
  });
});

describe("sales reconciliation", () => {
  it("recomputes totalSales from paid snapshots only, repeatably", async () => {
    // A further paid fixture: alpha x1, beta quantity 2 (snapshot
    // quantity field), plus a snapshot item for a missing product.
    await db.collection("orders").insertOne(
      makeOrder(buyerId, [
        { productId: products.alpha._id, name: "Phase15B Alpha" },
        { productId: products.beta._id, name: "Phase15B Beta", quantity: 2 },
        { productId: new ObjectId(), name: "Phase15B Missing" },
      ], { sessionId: "cs_15b_fixture_paid", status: "paid", totalAmount: 100 })
    );
    // A pending fixture must never count.
    await db.collection("orders").insertOne(
      makeOrder(buyerId, [
        { productId: products.alpha._id, name: "Phase15B Alpha" },
      ], { sessionId: "cs_15b_fixture_pending", totalAmount: 29 })
    );

    // Capture pre-existing products so after() can restore them.
    const fixtureIds = [products.alpha._id, products.beta._id, products.archived._id];
    const others = await db.collection("products")
      .find({ _id: { $nin: fixtureIds } })
      .project({ totalSales: 1 })
      .toArray();
    savedRealProductSales = others.map((p) => ({ id: p._id, totalSales: p.totalSales ?? 0 }));

    const first = await reconcileProductTotalSales();
    assert.ok(first.productsChecked >= 3);
    // Paid snapshots containing fixtures at this point:
    // alpha: alreadyPaid seed (1) + main (1) + fixture paid (1) = 3
    // beta:  main (1) + fixture paid quantity 2 = 3
    // archived: archived order (1) = 1 (seed 3 had no paid snapshots)
    assert.equal(await productSales(products.alpha._id), 3);
    assert.equal(await productSales(products.beta._id), 3);
    assert.equal(await productSales(products.archived._id), 1);

    const second = await reconcileProductTotalSales();
    assert.equal(second.productsUpdated, 0);
    assert.equal(await productSales(products.alpha._id), 3);
    assert.equal(await productSales(products.beta._id), 3);
    assert.equal(await productSales(products.archived._id), 1);
  });
});
