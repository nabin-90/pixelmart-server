import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for seller sales/earnings and admin
// order/payment record APIs (Phase 15D-A). Real Express app +
// real database, local test JWKS, disposable fixtures deleted
// in after(). Financial assertions use paid order snapshots.

const KID = "phase15d-test-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let users = {};
let orders = {};

const stamp = Date.now();
const emails = {
  buyer1: `phase15d.buyer1.${stamp}@example.com`,
  buyer2: `phase15d.buyer2.${stamp}@example.com`,
  seller1: `phase15d.seller1.${stamp}@example.com`,
  seller2: `phase15d.seller2.${stamp}@example.com`,
  admin: `phase15d.admin.${stamp}@example.com`,
  blockedSeller: `phase15d.blocked.${stamp}@example.com`,
};

function monthsAgo(n, day = 10) {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, day, 12));
}
function monthKey(date) {
  return date.toISOString().slice(0, 7);
}

async function tokenFor(user) {
  const id = String(user._id);
  return new SignJWT({ id, role: user.role })
    .setProtectedHeader({ alg: "EdDSA", kid: KID })
    .setSubject(id)
    .setIssuer(process.env.BETTER_AUTH_URL)
    .setAudience(process.env.BETTER_AUTH_URL)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(privateKey);
}

async function req(method, path, { token } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

function makeOrder(buyer, items, { sessionId, status = "paid", paidAt, totalAmount, paymentIntentId = null, sessionStatus, lastPaymentError }) {
  const now = new Date();
  return {
    buyerId: buyer._id,
    items: items.map((item) => ({
      productId: item.productId,
      sellerId: item.sellerId,
      sellerName: item.sellerName,
      name: item.name,
      unitPrice: item.unitPrice,
      regularPrice: 100,
      discountPrice: null,
      ...(item.quantity ? { quantity: item.quantity } : {}),
    })),
    totalAmount,
    status,
    idempotencyKey: `seed-15d-${sessionId}-${stamp}`,
    payment: {
      provider: "stripe",
      sessionId,
      sessionStatus: sessionStatus || (status === "paid" ? "complete" : "open"),
      paymentIntentId,
      paidAt: status === "paid" ? (paidAt || now) : null,
      attemptCount: 1,
      ...(lastPaymentError ? { lastPaymentError } : {}),
    },
    createdAt: paidAt || now,
    updatedAt: now,
  };
}

let alphaId; let epsilonId;
const sentEventIds = [];

before(async () => {
  const keyPair = await generateKeyPair("Ed25519");
  privateKey = keyPair.privateKey;
  const publicJwk = { ...(await exportJWK(keyPair.publicKey)), kid: KID, alg: "EdDSA" };
  jwksServer = http.createServer((rq, rs) => {
    if (rq.url === "/api/auth/jwks") {
      rs.writeHead(200, { "content-type": "application/json" });
      rs.end(JSON.stringify({ keys: [publicJwk] }));
    } else { rs.writeHead(404); rs.end(); }
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  process.env.BETTER_AUTH_URL = `http://127.0.0.1:${jwksServer.address().port}`;

  const app = (await import("../src/app.js")).default;
  const dbModule = await import("../src/config/db.js");
  ({ closeDB } = dbModule);
  db = await dbModule.connectDB();

  const now = new Date();
  const makeUser = (name, email, role, extra = {}) => ({
    name, email, emailVerified: false, image: "https://example.com/avatar.jpg",
    bio: `${name} bio`, role, status: "active", createdAt: now, updatedAt: now, ...extra,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase15D Buyer One", emails.buyer1, "buyer"),
    makeUser("Phase15D Buyer Two", emails.buyer2, "buyer"),
    makeUser("Phase15D Seller One", emails.seller1, "seller"),
    makeUser("Phase15D Seller Two", emails.seller2, "seller"),
    makeUser("Phase15D Admin", emails.admin, "admin"),
    makeUser("Phase15D Blocked Seller", emails.blockedSeller, "seller", { status: "blocked" }),
  ]);
  const byEmail = {};
  for (const id of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: id });
    byEmail[doc.email] = doc;
  }
  users = {
    buyer1: byEmail[emails.buyer1], buyer2: byEmail[emails.buyer2],
    seller1: byEmail[emails.seller1], seller2: byEmail[emails.seller2],
    admin: byEmail[emails.admin], blockedSeller: byEmail[emails.blockedSeller],
  };

  alphaId = new ObjectId();
  epsilonId = new ObjectId();
  const alphaItem = (unitPrice, extra = {}) => ({
    productId: alphaId, sellerId: users.seller1._id, sellerName: users.seller1.name,
    name: "Phase15D Alpha", unitPrice, ...extra,
  });
  const epsilonItem = (unitPrice, extra = {}) => ({
    productId: epsilonId, sellerId: users.seller2._id, sellerName: users.seller2.name,
    name: "Phase15D Epsilon", unitPrice, ...extra,
  });

  const docs = [
    makeOrder(users.buyer1, [alphaItem(60), epsilonItem(50)], {
      sessionId: `cs_fixture_o1_${stamp}`, paidAt: monthsAgo(1), totalAmount: 110, paymentIntentId: "pi_fixture_1",
    }),
    makeOrder(users.buyer1, [alphaItem(60, { quantity: 2 })], {
      sessionId: `cs_fixture_o2_${stamp}`, paidAt: monthsAgo(0), totalAmount: 120, paymentIntentId: "pi_fixture_2",
    }),
    makeOrder(users.buyer1, [alphaItem(60)], {
      sessionId: `cs_fixture_o3_${stamp}`, status: "pending_payment", totalAmount: 60,
      sessionStatus: "open",
      lastPaymentError: { code: "card_declined", message: "Your card was declined." },
    }),
    makeOrder(users.buyer2, [epsilonItem(25.5)], {
      sessionId: `cs_fixture_o4_${stamp}`, paidAt: monthsAgo(2), totalAmount: 25.5, paymentIntentId: "pi_fixture_4",
    }),
  ];
  const insertedOrders = await db.collection("orders").insertMany(docs);
  const ids = Object.values(insertedOrders.insertedIds);
  orders = { o1: ids[0], o2: ids[1], o3: ids[2], o4: ids[3] };

  const events = [
    { _id: `evt_phase15d_1_${stamp}`, type: "checkout.session.completed", orderId: orders.o1, processedAt: new Date(monthsAgo(1).getTime() + 1000) },
    { _id: `evt_phase15d_2_${stamp}`, type: "checkout.session.expired", orderId: orders.o3, processedAt: new Date(monthsAgo(0).getTime() + 2000) },
  ];
  sentEventIds.push(...events.map((e) => e._id));
  await db.collection("payment_events").insertMany(events);

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    const userIds = Object.values(users).map((u) => u._id);
    await db.collection("payment_events").deleteMany({ _id: { $in: sentEventIds } });
    await db.collection("orders").deleteMany({ buyerId: { $in: userIds } });
    await db.collection("user").deleteMany({ _id: { $in: userIds } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("authorization", () => {
  it("guest 401; wrong roles 403; blocked seller 403", async () => {
    assert.equal((await req("GET", "/api/seller/sales")).status, 401);
    assert.equal((await req("GET", "/api/seller/earnings")).status, 401);
    assert.equal((await req("GET", "/api/admin/orders")).status, 401);
    assert.equal((await req("GET", "/api/admin/payments")).status, 401);
    assert.equal((await req("GET", "/api/seller/sales", { token: await tokenFor(users.buyer1) })).status, 403);
    assert.equal((await req("GET", "/api/seller/earnings", { token: await tokenFor(users.admin) })).status, 403);
    assert.equal((await req("GET", "/api/admin/orders", { token: await tokenFor(users.seller1) })).status, 403);
    assert.equal((await req("GET", "/api/admin/payments", { token: await tokenFor(users.buyer1) })).status, 403);
    assert.equal((await req("GET", "/api/seller/sales", { token: await tokenFor(users.blockedSeller) })).status, 403);
  });
});

describe("seller sales", () => {
  it("returns only own paid items with correct cents math and quantity", async () => {
    const { status, body } = await req("GET", "/api/seller/sales", { token: await tokenFor(users.seller1) });
    assert.equal(status, 200, JSON.stringify(body));
    const sales = body.data;
    assert.equal(sales.length, 2); // O2 alpha, O1 alpha — pending O3 and seller2 epsilon excluded
    assert.ok(sales.every((s) => s.productId === String(alphaId)));
    // Newest first: O2 (this month, qty 2) then O1.
    assert.equal(sales[0].orderId, String(orders.o2));
    assert.equal(sales[0].quantity, 2);
    assert.equal(sales[0].grossSale, 120);
    assert.equal(sales[0].commission, 12);
    assert.equal(sales[0].netEarnings, 108);
    assert.equal(sales[1].orderId, String(orders.o1));
    assert.equal(sales[1].quantity, 1);
    assert.equal(sales[1].grossSale, 60);
    assert.equal(sales[1].commission, 6);
    assert.equal(sales[1].netEarnings, 54);
    assert.equal(sales[1].productName, "Phase15D Alpha");
    // No buyer-sensitive or internal fields anywhere in the payload.
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes("buyer1") && !raw.includes("cs_fixture") && !raw.includes("idempotencyKey"));
  });

  it("seller2 sees only their items, with fractional-cent-safe math", async () => {
    const { body } = await req("GET", "/api/seller/sales", { token: await tokenFor(users.seller2) });
    assert.equal(body.data.length, 2);
    const o4 = body.data.find((s) => s.orderId === String(orders.o4));
    assert.equal(o4.grossSale, 25.5);
    assert.equal(o4.commission, 2.55);
    assert.equal(o4.netEarnings, 22.95);
  });
});

describe("seller earnings", () => {
  it("totals and monthly history from paid snapshots only", async () => {
    const { status, body } = await req("GET", "/api/seller/earnings", { token: await tokenFor(users.seller1) });
    assert.equal(status, 200);
    const d = body.data;
    assert.equal(d.totalGrossSales, 180);
    assert.equal(d.totalCommission, 18);
    assert.equal(d.totalNetEarnings, 162);
    assert.equal(d.totalUnitsSold, 3);
    assert.equal(d.earningsHistory.length, 12);
    const thisMonth = d.earningsHistory.find((m) => m.month === monthKey(monthsAgo(0)));
    assert.equal(thisMonth.grossSales, 120);
    assert.equal(thisMonth.netEarnings, 108);
    assert.equal(thisMonth.unitsSold, 2);
    const lastMonth = d.earningsHistory.find((m) => m.month === monthKey(monthsAgo(1)));
    assert.equal(lastMonth.grossSales, 60);
    assert.equal(lastMonth.netEarnings, 54);
  });
});

describe("admin orders", () => {
  it("list includes buyer identity, items, totals, status filter works", async () => {
    const token = await tokenFor(users.admin);
    const all = await req("GET", "/api/admin/orders", { token });
    assert.equal(all.status, 200);
    const mine = all.body.data.filter((o) => [orders.o1, orders.o2, orders.o3, orders.o4].some((id) => String(id) === o.id));
    assert.equal(mine.length, 4);
    const o1 = mine.find((o) => o.id === String(orders.o1));
    assert.equal(o1.buyer.email, emails.buyer1);
    assert.equal(o1.totalAmount, 110);
    assert.equal(o1.items.length, 2);
    assert.ok(!("idempotencyKey" in o1));

    const paidOnly = await req("GET", "/api/admin/orders?status=paid", { token });
    assert.ok(paidOnly.body.data.every((o) => o.status === "paid"));
    assert.ok(!paidOnly.body.data.some((o) => o.id === String(orders.o3)));

    const pendingOnly = await req("GET", "/api/admin/orders?status=pending_payment", { token });
    assert.ok(pendingOnly.body.data.every((o) => o.status === "pending_payment"));
    assert.ok(pendingOnly.body.data.some((o) => o.id === String(orders.o3)));

    assert.equal((await req("GET", "/api/admin/orders?status=bogus", { token })).status, 400);
  });

  it("search by order id and by buyer email", async () => {
    const token = await tokenFor(users.admin);
    const byId = await req("GET", `/api/admin/orders?search=${orders.o1}`, { token });
    assert.deepEqual(byId.body.data.map((o) => o.id), [String(orders.o1)]);

    const byEmail = await req("GET", `/api/admin/orders?search=${encodeURIComponent(emails.buyer1.split("@")[0])}`, { token });
    assert.ok(byEmail.body.data.length >= 3);
    assert.ok(byEmail.body.data.every((o) => o.buyer?.email === emails.buyer1));
  });

  it("detail returns safe payment summary and webhook events; 400/404 handled", async () => {
    const token = await tokenFor(users.admin);
    const { status, body } = await req("GET", `/api/admin/orders/${orders.o1}`, { token });
    assert.equal(status, 200);
    assert.equal(body.data.payment.transactionId, "pi_fixture_1");
    assert.equal(body.data.payment.sessionStatus, "complete");
    assert.ok(body.data.payment.paidAt);
    assert.ok(body.data.webhookEvents.some((e) => e.type === "checkout.session.completed"));
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes(`cs_fixture_o1_${stamp}`), "session id never exposed");
    assert.ok(!raw.includes("seed-15d"), "idempotency key never exposed");
    assert.ok(!/sk_|whsec_/.test(raw), "no secrets exposed");

    const pending = await req("GET", `/api/admin/orders/${orders.o3}`, { token });
    assert.equal(pending.body.data.payment.transactionId, null);
    assert.equal(pending.body.data.payment.lastPaymentError.code, "card_declined");

    assert.equal((await req("GET", "/api/admin/orders/abc", { token })).status, 400);
    assert.equal((await req("GET", "/api/admin/orders/0123456789abcdef01234567", { token })).status, 404);
  });

  it("admin has no capability to mark an order paid", async () => {
    const token = await tokenFor(users.admin);
    for (const [method, path] of [
      ["POST", `/api/admin/orders/${orders.o3}/pay`],
      ["PATCH", `/api/admin/orders/${orders.o3}/paid`],
      ["PATCH", `/api/admin/orders/${orders.o3}`],
      ["POST", `/api/admin/orders/${orders.o3}`],
    ]) {
      const { status } = await req(method, path, { token });
      assert.equal(status, 404, `${method} ${path}`);
    }
    const doc = await db.collection("orders").findOne({ _id: orders.o3 });
    assert.equal(doc.status, "pending_payment");
  });
});

describe("admin payments", () => {
  it("transaction id, buyer, gateway, amount, status and validation details", async () => {
    const token = await tokenFor(users.admin);
    const { status, body } = await req("GET", "/api/admin/payments?search=pi_fixture_1", { token });
    assert.equal(status, 200);
    assert.equal(body.data.length, 1);
    const row = body.data[0];
    assert.equal(row.transactionId, "pi_fixture_1");
    assert.equal(row.orderId, String(orders.o1));
    assert.equal(row.buyer.email, emails.buyer1);
    assert.equal(row.gateway, "stripe");
    assert.equal(row.amount, 110);
    assert.equal(row.paymentStatus, "paid");
    assert.ok(row.validationDate);
    assert.equal(row.sessionStatus, "complete");
    assert.equal(row.latestWebhookEvent.type, "checkout.session.completed");
    assert.ok(row.latestWebhookEvent.processedAt);
    assert.equal(row.webhookEventCount, 1);
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes(`cs_fixture_o1_${stamp}`));
    assert.ok(!/sk_|whsec_/.test(raw));
  });

  it("unpaid orders stay visibly unpaid with null transaction id; status filter works", async () => {
    const token = await tokenFor(users.admin);
    const { body } = await req("GET", "/api/admin/payments?status=pending_payment", { token });
    assert.ok(body.data.every((p) => p.paymentStatus === "pending_payment"));
    const o3 = body.data.find((p) => p.orderId === String(orders.o3));
    assert.ok(o3);
    assert.equal(o3.transactionId, null);
    assert.equal(o3.validationDate, null);
    assert.equal(o3.sessionStatus, "open");
    assert.equal(o3.lastPaymentError.code, "card_declined");
    assert.equal(o3.latestWebhookEvent.type, "checkout.session.expired");

    const bad = await req("GET", "/api/admin/payments?status=nope", { token });
    assert.equal(bad.status, 400);
  });
});
