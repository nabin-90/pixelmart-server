import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for backend pagination (Phase 15E-A) on the
// public products list and admin users list. Real Express app +
// real database, local test JWKS. Assertions are fixture-relative
// (unique search term / DB-computed slices) because the shared
// database holds real records. All fixtures cleaned in after().

const KID = "phase15e-test-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let users = {};
let productIds = [];
let uiKitsCategoryId;

const stamp = Date.now();
const SEARCH = `phase15e${stamp}`;
const emails = {
  seller: `phase15e.seller.${stamp}@example.com`,
  blockedSeller: `phase15e.blocked.${stamp}@example.com`,
  admin: `phase15e.admin.${stamp}@example.com`,
  buyer: `phase15e.buyer.${stamp}@example.com`,
};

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

let productCounter = 0;
function makeProduct(seller, overrides = {}) {
  productCounter += 1;
  const now = new Date(Date.UTC(2026, 0, productCounter, 12));
  return {
    name: `${SEARCH} Product ${String(productCounter).padStart(2, "0")}`,
    slug: `${SEARCH}-p${productCounter}`,
    shortDescription: "Pagination test product",
    description: "Pagination test product",
    categoryId: uiKitsCategoryId,
    categoryName: "UI Kits",
    thumbnail: "https://example.com/thumb.jpg",
    previewImages: [],
    regularPrice: 999,
    discountPrice: null,
    finalPrice: 100, // overridden per fixture below
    tags: [],
    software: "Figma",
    fileType: "ZIP",
    fileSize: 1024,
    averageRating: 0,
    reviewCount: 0,
    totalSales: 0,
    sellerId: seller._id,
    sellerName: seller.name,
    status: "approved",
    rejectionReason: null,
    archivedAt: null,
    digitalFile: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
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
    } else { rs.writeHead(404); rs.end(); }
  });
  await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  process.env.BETTER_AUTH_URL = `http://127.0.0.1:${jwksServer.address().port}`;

  const app = (await import("../src/app.js")).default;
  const dbModule = await import("../src/config/db.js");
  ({ closeDB } = dbModule);
  db = await dbModule.connectDB();

  const uiKits = await db.collection("categories").findOne({ slug: "ui-kits" });
  uiKitsCategoryId = uiKits?._id || new ObjectId();

  const now = new Date();
  const makeUser = (name, email, role, status = "active") => ({
    name, email, emailVerified: false, image: "https://example.com/avatar.jpg",
    bio: `${name} bio`, role, status, createdAt: now, updatedAt: now,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase15E Seller", emails.seller, "seller"),
    makeUser("Phase15E Blocked Seller", emails.blockedSeller, "seller", "blocked"),
    makeUser("Phase15E Admin", emails.admin, "admin"),
    makeUser("Phase15E Buyer", emails.buyer, "buyer"),
  ]);
  const byEmail = {};
  for (const id of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: id });
    byEmail[doc.email] = doc;
  }
  users = {
    seller: byEmail[emails.seller],
    blockedSeller: byEmail[emails.blockedSeller],
    admin: byEmail[emails.admin],
    buyer: byEmail[emails.buyer],
  };

  // 15 paginatable approved products: prices 10,20,...,150;
  // first three carry a 5.0 averageRating.
  const approved = [];
  for (let i = 1; i <= 15; i += 1) {
    approved.push(makeProduct(users.seller, {
      finalPrice: i * 10,
      regularPrice: i * 10,
      averageRating: i <= 3 ? 5 : 0,
    }));
  }
  // Never-public fixtures sharing the search term:
  approved.push(makeProduct(users.seller, { status: "pending", finalPrice: 5 }));
  approved.push(makeProduct(users.seller, { status: "rejected", finalPrice: 5 }));
  approved.push(makeProduct(users.blockedSeller, { finalPrice: 5 }));

  const insertedProducts = await db.collection("products").insertMany(approved);
  productIds = Object.values(insertedProducts.insertedIds);

  // 15 disposable buyers with staggered createdAt (admin paging).
  const buyerDocs = [];
  for (let i = 1; i <= 15; i += 1) {
    buyerDocs.push({
      name: `Phase15E Paged Buyer ${i}`,
      email: `phase15e.paged${i}.${stamp}@example.com`,
      emailVerified: false,
      image: "https://example.com/avatar.jpg",
      role: "buyer",
      status: "active",
      createdAt: new Date(Date.UTC(2026, 1, i, 12)),
      updatedAt: now,
    });
  }
  await db.collection("user").insertMany(buyerDocs);

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    await db.collection("products").deleteMany({ _id: { $in: productIds } });
    await db.collection("user").deleteMany({
      $or: [
        { _id: { $in: Object.values(users).map((u) => u._id) } },
        { email: new RegExp(`^phase15e\\.paged\\d+\\.${stamp}@`) },
      ],
    });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("explore products pagination", () => {
  it("defaults: page 1, size 12, accurate metadata over fixture search", async () => {
    const { status, body } = await req(`/api/products?search=${SEARCH}`);
    assert.equal(status, 200);
    assert.equal(body.data.length, 12);
    assert.deepEqual(body.pagination, {
      totalCount: 15,
      page: 1,
      totalPages: 2,
      pageSize: 12,
    });
    // recently-added default sort: newest fixture first.
    assert.match(body.data[0].name, /Product 15/);
  });

  it("page 1 and page 2 (size 5) partition the set with no overlap or gaps", async () => {
    const seen = [];
    for (const page of [1, 2, 3]) {
      const { body } = await req(`/api/products?search=${SEARCH}&size=5&page=${page}`);
      assert.equal(body.pagination.totalCount, 15);
      assert.equal(body.pagination.totalPages, 3);
      assert.equal(body.pagination.pageSize, 5);
      assert.equal(body.pagination.page, page);
      assert.equal(body.data.length, 5);
      seen.push(...body.data.map((p) => p.id));
    }
    assert.equal(new Set(seen).size, 15);
    const fourth = await req(`/api/products?search=${SEARCH}&size=5&page=4`);
    assert.deepEqual(fourth.body.data, []);
    assert.equal(fourth.body.pagination.totalPages, 3);
  });

  it("search + filters + sorting + pagination compose", async () => {
    // Price ascending over the 15 fixtures: 10..150 step 10.
    const p2 = await req(`/api/products?search=${SEARCH}&sort=price-low-to-high&size=5&page=2`);
    assert.deepEqual(p2.body.data.map((p) => p.finalPrice), [60, 70, 80, 90, 100]);
    assert.match(p2.body.data[0].name, /Product 06/);

    const cheap = await req(`/api/products?search=${SEARCH}&maxPrice=50&size=2&page=3`);
    assert.equal(cheap.body.pagination.totalCount, 5);
    assert.equal(cheap.body.pagination.totalPages, 3);
    assert.equal(cheap.body.data.length, 1);

    const rated = await req(`/api/products?search=${SEARCH}&minRating=4.5`);
    assert.equal(rated.body.pagination.totalCount, 3);

    const byCategory = await req(
      `/api/products?search=${SEARCH}&categoryId=${uiKitsCategoryId}`
    );
    assert.equal(byCategory.body.pagination.totalCount, 15);
    const otherCategory = await req(
      `/api/products?search=${SEARCH}&categoryId=${new ObjectId()}`
    );
    assert.equal(otherCategory.body.pagination.totalCount, 0);
  });

  it("never returns pending/rejected/blocked-seller products", async () => {
    const { body } = await req(`/api/products?search=${SEARCH}&size=50`);
    assert.equal(body.pagination.totalCount, 15);
    assert.ok(body.data.every((p) => p.sellerId === String(users.seller._id)));
  });

  it("empty result metadata is accurate", async () => {
    const { body } = await req("/api/products?search=nomatch-phase15e-xyz");
    assert.deepEqual(body.data, []);
    assert.deepEqual(body.pagination, {
      totalCount: 0,
      page: 1,
      totalPages: 0,
      pageSize: 12,
    });
  });

  it("invalid page/size values are 400", async () => {
    for (const qs of ["page=0", "page=-1", "page=abc", "page=1.5", "size=0", "size=-3", "size=abc", "size=51", "size=1000"]) {
      const { status } = await req(`/api/products?search=${SEARCH}&${qs}`);
      assert.equal(status, 400, qs);
    }
  });
});

describe("admin users pagination", () => {
  it("pages match the DB-ordered slice exactly, with metadata", async () => {
    const token = await tokenFor(users.admin);
    const all = await db.collection("user")
      .find({})
      .sort({ createdAt: 1, _id: 1 })
      .project({ _id: 1 })
      .toArray();
    const expectedTotal = all.length;
    const expectedIds = all.map((u) => String(u._id));

    const page1 = await req("/api/admin/users?size=5&page=1", { token });
    assert.equal(page1.status, 200);
    assert.deepEqual(page1.body.data.map((u) => u.id), expectedIds.slice(0, 5));
    assert.equal(page1.body.pagination.totalCount, expectedTotal);
    assert.equal(page1.body.pagination.pageSize, 5);
    assert.equal(page1.body.pagination.totalPages, Math.ceil(expectedTotal / 5));

    const page2 = await req("/api/admin/users?size=5&page=2", { token });
    assert.deepEqual(page2.body.data.map((u) => u.id), expectedIds.slice(5, 10));
    const overlap = page1.body.data.map((u) => u.id).filter((id) => page2.body.data.some((u) => u.id === id));
    assert.deepEqual(overlap, []);

    const defaults = await req("/api/admin/users", { token });
    assert.equal(defaults.body.pagination.page, 1);
    assert.equal(defaults.body.pagination.pageSize, 12);
    assert.equal(defaults.body.data.length, Math.min(12, expectedTotal));
    // Serializer security unchanged: no password-ish fields leak.
    assert.ok(!("password" in defaults.body.data[0]));
    assert.ok(!("hashedPassword" in defaults.body.data[0]));
  });

  it("invalid page/size are 400; guest and non-admin are rejected", async () => {
    assert.equal((await req("/api/admin/users?page=0")).status, 401);
    assert.equal((await req("/api/admin/users", { token: await tokenFor(users.buyer) })).status, 403);
    assert.equal((await req("/api/admin/users", { token: await tokenFor(users.seller) })).status, 403);
    const token = await tokenFor(users.admin);
    for (const qs of ["page=0", "page=-2", "size=0", "size=51", "size=abc", "page=2.5"]) {
      assert.equal((await req(`/api/admin/users?${qs}`, { token })).status, 400, qs);
    }
  });
});
