import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for dashboard statistics (Phase 15C). Real
// Express app + real database with aggregation pipelines, local
// test JWKS, disposable fixtures (users/products/orders/reviews),
// all deleted in after(). Admin assertions are computed relative
// to live DB counts because the shared database holds real users.

const KID = "phase15c-test-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let markOrderItemDownloaded;
let users = {};
let products = {};
let orders = {};

const stamp = Date.now();
const emails = {
  buyer1: `phase15c.buyer1.${stamp}@example.com`,
  buyer2: `phase15c.buyer2.${stamp}@example.com`,
  seller1: `phase15c.seller1.${stamp}@example.com`,
  seller2: `phase15c.seller2.${stamp}@example.com`,
  admin: `phase15c.admin.${stamp}@example.com`,
  blockedBuyer: `phase15c.blocked.${stamp}@example.com`,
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

async function req(path, { token } = {}) {
  const res = await fetch(base + path, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

let slugCounter = 0;
function makeProduct(seller, name, status = "approved", { hasFile = true } = {}) {
  slugCounter += 1;
  const now = new Date();
  return {
    name,
    slug: `phase15c-${slugCounter}-${stamp}`,
    shortDescription: "Stats test product",
    description: "Stats test product",
    categoryId: new ObjectId(),
    categoryName: "UI Kits",
    thumbnail: "https://example.com/thumb.jpg",
    previewImages: [],
    regularPrice: 100,
    discountPrice: null,
    finalPrice: 60,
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
    digitalFile: hasFile
      ? { fileId: new ObjectId(), originalName: "f.zip", mimeType: "application/zip", sizeBytes: 10, uploadedAt: now }
      : null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeOrder(buyer, items, { sessionId, status = "paid", paidAt, totalAmount }) {
  const now = new Date();
  return {
    buyerId: buyer._id,
    items: items.map((item) => ({
      productId: item.product._id,
      sellerId: item.product.sellerId,
      sellerName: item.product.sellerName,
      name: item.product.name,
      unitPrice: item.unitPrice,
      regularPrice: 100,
      discountPrice: null,
      ...(item.quantity ? { quantity: item.quantity } : {}),
      ...(item.lastDownloadedAt ? { lastDownloadedAt: item.lastDownloadedAt } : {}),
    })),
    totalAmount,
    status,
    idempotencyKey: `seed-15c-${sessionId}-${stamp}`,
    payment: {
      provider: "stripe",
      sessionId,
      sessionStatus: status === "paid" ? "complete" : "open",
      paymentIntentId: status === "paid" ? `pi_seed_${sessionId}` : null,
      paidAt: status === "paid" ? (paidAt || now) : null,
      attemptCount: 1,
    },
    createdAt: paidAt || now,
    updatedAt: now,
  };
}

before(async () => {
  const keyPair = await generateKeyPair("Ed25519");
  privateKey = keyPair.privateKey;
  const publicJwk = { ...(await exportJWK(keyPair.publicKey)), kid: KID, alg: "EdDSA" };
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
  ({ markOrderItemDownloaded } = await import("../src/services/checkout.service.js"));

  const now = new Date();
  const makeUser = (name, email, role, extra = {}) => ({
    name, email, emailVerified: false, image: "https://example.com/avatar.jpg",
    bio: `${name} bio`, role, status: "active", createdAt: now, updatedAt: now, ...extra,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase15C Buyer One", emails.buyer1, "buyer"),
    makeUser("Phase15C Buyer Two", emails.buyer2, "buyer"),
    makeUser("Phase15C Seller One", emails.seller1, "seller"),
    makeUser("Phase15C Seller Two", emails.seller2, "seller"),
    makeUser("Phase15C Admin", emails.admin, "admin"),
    makeUser("Phase15C Blocked", emails.blockedBuyer, "buyer", { status: "blocked" }),
  ]);
  const byEmail = {};
  for (const id of Object.values(inserted.insertedIds)) {
    byEmail[(await db.collection("user").findOne({ _id: id })).email] = await db.collection("user").findOne({ _id: id });
  }
  users = {
    buyer1: byEmail[emails.buyer1], buyer2: byEmail[emails.buyer2],
    seller1: byEmail[emails.seller1], seller2: byEmail[emails.seller2],
    admin: byEmail[emails.admin], blockedBuyer: byEmail[emails.blockedBuyer],
  };

  const insertedProducts = await db.collection("products").insertMany([
    makeProduct(users.seller1, "Phase15C Alpha", "approved"),
    makeProduct(users.seller1, "Phase15C Beta", "approved", { hasFile: false }),
    makeProduct(users.seller1, "Phase15C Gamma", "pending"),
    makeProduct(users.seller1, "Phase15C Delta", "rejected"),
    makeProduct(users.seller2, "Phase15C Epsilon", "approved"),
  ]);
  const byName = {};
  for (const id of Object.values(insertedProducts.insertedIds)) {
    const doc = await db.collection("products").findOne({ _id: id });
    byName[doc.name] = doc;
  }
  products = {
    alpha: byName["Phase15C Alpha"], beta: byName["Phase15C Beta"],
    gamma: byName["Phase15C Gamma"], delta: byName["Phase15C Delta"],
    epsilon: byName["Phase15C Epsilon"],
  };

  const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
  const orderDocs = [
    makeOrder(users.buyer1, [
      { product: products.alpha, unitPrice: 60 },
      { product: products.beta, unitPrice: 40, lastDownloadedAt: yesterday },
    ], { sessionId: `cs_15c_o1_${stamp}`, paidAt: monthsAgo(1), totalAmount: 100 }),
    makeOrder(users.buyer1, [
      { product: products.alpha, unitPrice: 60, quantity: 2 },
    ], { sessionId: `cs_15c_o2_${stamp}`, paidAt: monthsAgo(0), totalAmount: 120 }),
    makeOrder(users.buyer1, [
      { product: products.alpha, unitPrice: 60 },
    ], { sessionId: `cs_15c_o3_${stamp}`, status: "pending_payment", totalAmount: 60 }),
    makeOrder(users.buyer2, [
      { product: products.epsilon, unitPrice: 50 },
    ], { sessionId: `cs_15c_o4_${stamp}`, paidAt: monthsAgo(13), totalAmount: 50 }),
    makeOrder(users.buyer1, [
      { product: products.epsilon, unitPrice: 10 },
    ], { sessionId: `cs_15c_o5_${stamp}`, paidAt: monthsAgo(2), totalAmount: 10 }),
  ];
  const insertedOrders = await db.collection("orders").insertMany(orderDocs);
  const orderIds = Object.values(insertedOrders.insertedIds);
  orders = { o1: orderIds[0], o2: orderIds[1], o5: orderIds[4] };

  const reviewNow = new Date();
  await db.collection("reviews").insertMany([
    { buyerId: users.buyer1._id, productId: products.alpha._id, sellerId: users.seller1._id, orderId: orders.o1, rating: 5, comment: "great", isRemoved: false, removedBy: null, removedReason: null, removedAt: null, createdAt: reviewNow, updatedAt: reviewNow },
    { buyerId: users.buyer1._id, productId: products.beta._id, sellerId: users.seller1._id, orderId: orders.o1, rating: 3, comment: "ok", isRemoved: false, removedBy: null, removedReason: null, removedAt: null, createdAt: reviewNow, updatedAt: reviewNow },
    { buyerId: users.buyer2._id, productId: products.alpha._id, sellerId: users.seller1._id, orderId: orders.o1, rating: 4, comment: "removed one", isRemoved: true, removedBy: users.admin._id, removedReason: "spam", removedAt: reviewNow, createdAt: reviewNow, updatedAt: reviewNow },
  ]);

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    const userIds = Object.values(users).map((u) => u._id);
    await db.collection("reviews").deleteMany({ buyerId: { $in: userIds } });
    await db.collection("orders").deleteMany({ buyerId: { $in: userIds } });
    await db.collection("products").deleteMany({ _id: { $in: Object.values(products).map((p) => p._id) } });
    await db.collection("user").deleteMany({ _id: { $in: userIds } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("authorization", () => {
  it("guest 401; wrong roles 403; blocked buyer 403 on every stats route", async () => {
    assert.equal((await req("/api/stats/buyer")).status, 401);
    assert.equal((await req("/api/stats/buyer", { token: await tokenFor(users.seller1) })).status, 403);
    assert.equal((await req("/api/stats/seller", { token: await tokenFor(users.buyer1) })).status, 403);
    assert.equal((await req("/api/stats/admin", { token: await tokenFor(users.buyer1) })).status, 403);
    assert.equal((await req("/api/stats/admin", { token: await tokenFor(users.seller1) })).status, 403);
    assert.equal((await req("/api/stats/buyer", { token: await tokenFor(users.blockedBuyer) })).status, 403);
    assert.equal((await req("/api/stats/seller", { token: await tokenFor(users.admin) })).status, 403);
  });
});

describe("buyer statistics", () => {
  it("paid-only totals, downloadable distinct products, active review count", async () => {
    const { status, body } = await req("/api/stats/buyer", { token: await tokenFor(users.buyer1) });
    assert.equal(status, 200, JSON.stringify(body));
    const d = body.data;
    assert.equal(d.totalPurchases, 3); // O1 + O2 + O5 paid; O3 pending excluded
    assert.equal(d.totalSpent, 230);
    // alpha (file) + epsilon (file); beta has no digital file.
    assert.equal(d.downloadableProducts, 2);
    assert.equal(d.totalReviews, 2);
    assert.equal(d.recentPurchases.length, 3);
    assert.equal(d.recentPurchases[0].orderId, String(orders.o2)); // newest paidAt
    assert.equal(d.recentPurchases[0].items[0].quantity, 2);
  });

  it("buyer2 is isolated (only their own paid order counts)", async () => {
    const { body } = await req("/api/stats/buyer", { token: await tokenFor(users.buyer2) });
    assert.equal(body.data.totalPurchases, 1);
    assert.equal(body.data.totalSpent, 50);
    assert.equal(body.data.downloadableProducts, 1);
    assert.equal(body.data.totalReviews, 0); // their review is removed
  });

  it("recent downloads reflect stored lastDownloadedAt and fresh tracking", async () => {
    await markOrderItemDownloaded(users.buyer1._id, orders.o2, products.alpha._id);
    const { body } = await req("/api/stats/buyer", { token: await tokenFor(users.buyer1) });
    const recent = body.data.recentDownloads;
    assert.ok(recent.length >= 2);
    assert.equal(recent[0].orderId, String(orders.o2));
    assert.equal(recent[0].productId, String(products.alpha._id));
    assert.ok(recent[0].downloadedAt);
    assert.ok(recent.some((r) => String(r.productId) === String(products.beta._id)));
    // Tracking is scoped: buyer2 cannot stamp buyer1's order.
    await markOrderItemDownloaded(users.buyer2._id, orders.o2, products.alpha._id);
    const again = await req("/api/stats/buyer", { token: await tokenFor(users.buyer1) });
    assert.equal(again.body.data.recentDownloads.length, recent.length);
  });
});

describe("seller statistics", () => {
  it("product counts, 10% commission / 90% net in cents, rating, best sellers", async () => {
    const { status, body } = await req("/api/stats/seller", { token: await tokenFor(users.seller1) });
    assert.equal(status, 200, JSON.stringify(body));
    const d = body.data;
    assert.deepEqual(
      [d.products.total, d.products.approved, d.products.pending, d.products.rejected],
      [4, 2, 1, 1]
    );
    // O1: 60 + 40; O2: 60 x qty2 = 120. Gross 220, commission 22, net 198.
    assert.equal(d.sales.unitsSold, 4);
    assert.equal(d.sales.grossSales, 220);
    assert.equal(d.sales.commission, 22);
    assert.equal(d.sales.netEarnings, 198);
    assert.equal(d.averageRating, 4); // active reviews 5 + 3; removed 4 excluded
    assert.equal(d.reviewCount, 2);
    assert.equal(d.bestSelling[0].productId, String(products.alpha._id));
    assert.equal(d.bestSelling[0].unitsSold, 3);
    assert.equal(d.bestSelling[0].grossSales, 180);
    assert.equal(d.bestSelling[1].productId, String(products.beta._id));
  });

  it("monthly series covers latest 12 months with correct groupings", async () => {
    const { body } = await req("/api/stats/seller", { token: await tokenFor(users.seller1) });
    const monthly = body.data.monthly;
    assert.equal(monthly.length, 12);
    const thisMonth = monthly.find((m) => m.month === monthKey(monthsAgo(0)));
    const lastMonth = monthly.find((m) => m.month === monthKey(monthsAgo(1)));
    assert.equal(thisMonth.unitsSold, 2);
    assert.equal(thisMonth.grossSales, 120);
    assert.equal(thisMonth.commission, 12);
    assert.equal(thisMonth.earnings, 108);
    assert.equal(lastMonth.unitsSold, 2);
    assert.equal(lastMonth.earnings, 90);
    assert.ok(monthly.filter((m) => m.unitsSold === 0).length >= 9);
  });

  it("seller2 isolation: only own snapshots count; 13-month-old sale outside series", async () => {
    const { body } = await req("/api/stats/seller", { token: await tokenFor(users.seller2) });
    const d = body.data;
    assert.equal(d.products.total, 1);
    assert.equal(d.sales.unitsSold, 2); // O4 (50) + O5 (10)
    assert.equal(d.sales.grossSales, 60);
    assert.equal(d.sales.commission, 6);
    assert.equal(d.sales.netEarnings, 54);
    assert.equal(d.averageRating, 0);
    // O5 (2 months ago) is in-series; O4 (13 months ago) is not.
    const twoAgo = d.monthly.find((m) => m.month === monthKey(monthsAgo(2)));
    assert.equal(twoAgo.unitsSold, 1);
    assert.equal(twoAgo.earnings, 9);
    assert.equal(d.monthly.reduce((s, m) => s + m.unitsSold, 0), 1);
  });
});

describe("admin statistics", () => {
  it("totals and verified revenue match live DB; pending never counts as revenue", async () => {
    const { status, body } = await req("/api/stats/admin", { token: await tokenFor(users.admin) });
    assert.equal(status, 200, JSON.stringify(body));
    const d = body.data;

    const userTotal = await db.collection("user").countDocuments({});
    const sellers = await db.collection("user").countDocuments({ role: "seller" });
    const buyers = await db.collection("user").countDocuments({ role: "buyer" });
    assert.equal(d.users.total, userTotal);
    assert.equal(d.users.sellers, sellers);
    assert.equal(d.users.buyers, buyers);
    assert.ok(d.users.sellers >= 2 && d.users.buyers >= 2);

    const productTotal = await db.collection("products").countDocuments({});
    const pending = await db.collection("products").countDocuments({ status: "pending" });
    assert.equal(d.products.total, productTotal);
    assert.equal(d.products.pending, pending);

    const orderTotal = await db.collection("orders").countDocuments({});
    assert.equal(d.orders.total, orderTotal);

    const paid = await db.collection("orders").find({ status: "paid" }).project({ totalAmount: 1 }).toArray();
    const expectedCents = paid.reduce((s, o) => s + Math.round(o.totalAmount * 100), 0);
    assert.equal(Math.round(d.verifiedRevenue * 100), expectedCents);
    // Fixture pending order (60) must not be in verified revenue:
    assert.ok(expectedCents >= (100 + 120 + 50 + 10) * 100);

    assert.equal(d.monthlySales.length, 12);
    const thisMonth = d.monthlySales.find((m) => m.month === monthKey(monthsAgo(0)));
    assert.ok(thisMonth.orders >= 1); // O2
    assert.ok(thisMonth.revenue >= 120);
    assert.equal(d.monthlyRegistrations.length, 12);
    const regThisMonth = d.monthlyRegistrations.find((m) => m.month === monthKey(monthsAgo(0)));
    assert.ok(regThisMonth.users >= 6);

    const distTotal = d.categoryDistribution.reduce((s, c) => s + c.products, 0);
    assert.equal(distTotal, productTotal);
    const uiKits = d.categoryDistribution.find((c) => c.category === "UI Kits");
    assert.ok(uiKits && uiKits.products >= 5);
  });
});
