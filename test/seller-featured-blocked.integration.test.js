import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";

// Regression tests for the Phase 9 seller changes (uncommitted when
// this file was added): GET /api/sellers/featured eligibility,
// blocked-seller invisibility on every public surface, and public
// serializer privacy. Runs the real Express app in-process against
// the real (pixelmart) database with disposable users/products
// inserted directly and deleted in after().
//
// Note: test files run in parallel against the same database, so
// featured assertions use global properties (max 4, counts sorted
// descending, every entry has >= 1 approved product) plus the
// absence/presence of THIS file's own sellers, rather than assuming
// this file is the only source of eligible sellers.

let appServer;
let base;
let db;
let closeDB;
let ids = {};
let productIds = [];
let blockedProductId;

const stamp = Date.now();
const emails = {
  top: `phase9.top.${stamp}@example.com`,
  mid: `phase9.mid.${stamp}@example.com`,
  low: `phase9.low.${stamp}@example.com`,
  pendingOnly: `phase9.pendingonly.${stamp}@example.com`,
  blocked: `phase9.blocked.${stamp}@example.com`,
  buyer: `phase9.buyer.${stamp}@example.com`,
  admin: `phase9.admin.${stamp}@example.com`,
};

async function req(method, path) {
  const res = await fetch(base + path, { method });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

let slugCounter = 0;
function makeProduct(seller, name, status, overrides = {}) {
  slugCounter += 1;
  const createdAt = new Date(Date.now() - slugCounter * 60 * 1000);
  return {
    name,
    slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${stamp}-${slugCounter}`,
    shortDescription: `${name} short description`,
    description: `${name} full description`,
    categoryId: new ObjectId(),
    categoryName: "UI Kits",
    thumbnail: "https://example.com/thumb.jpg",
    previewImages: [],
    regularPrice: 49,
    discountPrice: null,
    finalPrice: 49,
    tags: [],
    software: "Figma",
    fileType: "ZIP",
    fileSize: 1024,
    averageRating: 0,
    totalSales: 0,
    sellerId: seller._id,
    sellerName: seller.name,
    status,
    rejectionReason: null,
    archivedAt: status === "archived" ? createdAt : null,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

before(async () => {
  const app = (await import("../src/app.js")).default;
  const dbModule = await import("../src/config/db.js");
  ({ closeDB } = dbModule);
  db = await dbModule.connectDB();

  const now = new Date();
  const makeUser = (name, email, role, extra = {}) => ({
    name,
    email,
    emailVerified: false,
    role,
    status: "active",
    image: "https://example.com/avatar.jpg",
    bio: `${name} bio`,
    phone: "+1 555 010 2030",
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase9 Top Seller", emails.top, "seller"),
    makeUser("Phase9 Mid Seller", emails.mid, "seller"),
    makeUser("Phase9 Low Seller", emails.low, "seller"),
    makeUser("Phase9 Pending Seller", emails.pendingOnly, "seller"),
    makeUser("Phase9 Blocked Seller", emails.blocked, "seller", {
      status: "blocked",
    }),
    makeUser("Phase9 Buyer", emails.buyer, "buyer"),
    makeUser("Phase9 Admin", emails.admin, "admin"),
  ]);
  const byEmail = {};
  for (const insertedId of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: insertedId });
    byEmail[doc.email] = doc;
  }
  ids = {
    top: byEmail[emails.top],
    mid: byEmail[emails.mid],
    low: byEmail[emails.low],
    pendingOnly: byEmail[emails.pendingOnly],
    blocked: byEmail[emails.blocked],
    buyer: byEmail[emails.buyer],
    admin: byEmail[emails.admin],
  };

  const docs = [];
  // Top seller: 6 approved (more than any other test file's sellers).
  for (let i = 1; i <= 6; i += 1) {
    docs.push(
      makeProduct(ids.top, `Phase9 Top Product ${i}`, "approved", {
        totalSales: 5,
        averageRating: 4,
      })
    );
  }
  for (let i = 1; i <= 3; i += 1) {
    docs.push(makeProduct(ids.mid, `Phase9 Mid Product ${i}`, "approved"));
  }
  docs.push(makeProduct(ids.low, "Phase9 Low Product 1", "approved"));
  docs.push(
    makeProduct(ids.pendingOnly, "Phase9 Pending Product", "pending")
  );
  docs.push(
    makeProduct(ids.pendingOnly, "Phase9 Archived Product", "archived")
  );
  // Blocked seller would top every public ranking if not excluded.
  for (let i = 1; i <= 7; i += 1) {
    docs.push(
      makeProduct(ids.blocked, `Phase9 Blocked Product ${i}`, "approved", {
        totalSales: 999,
        averageRating: 5,
      })
    );
  }
  const insertedProducts = await db
    .collection("products")
    .insertMany(docs);
  productIds = Object.values(insertedProducts.insertedIds);
  // insertMany generated the _ids; resolve the blocked product id
  // directly from the database by name.
  const blockedDoc = await db
    .collection("products")
    .findOne({ name: "Phase9 Blocked Product 1" });
  blockedProductId = String(blockedDoc._id);

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    await db.collection("products").deleteMany({ _id: { $in: productIds } });
    await db
      .collection("user")
      .deleteMany({ _id: { $in: Object.values(ids).map((u) => u._id) } });
  } finally {
    appServer?.close();
    await closeDB?.();
  }
});

describe("GET /api/sellers/featured", () => {
  it("static route wins over /:id (200 array, not 400 invalid id)", async () => {
    const { status, body } = await req("GET", "/api/sellers/featured");
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.data));
  });

  it("returns at most 4 sellers, sorted by approved count descending", async () => {
    const { status, body } = await req("GET", "/api/sellers/featured");
    assert.equal(status, 200);
    assert.ok(body.data.length <= 4);
    const counts = body.data.map((s) => s.approvedProductCount);
    for (let i = 1; i < counts.length; i += 1) {
      assert.ok(counts[i - 1] >= counts[i], "counts non-increasing");
    }
    for (const entry of body.data) {
      assert.ok(entry.approvedProductCount >= 1);
    }
  });

  it("the eligible seller with the most approved products ranks first with an accurate count", async () => {
    const { body } = await req("GET", "/api/sellers/featured");
    assert.equal(body.data[0].id, String(ids.top._id));
    assert.equal(body.data[0].approvedProductCount, 6);
  });

  it("excludes blocked, product-less, pending-only, buyer and admin accounts", async () => {
    const { body } = await req("GET", "/api/sellers/featured");
    const featuredIds = body.data.map((s) => s.id);
    for (const excluded of [ids.blocked, ids.pendingOnly, ids.buyer, ids.admin]) {
      assert.ok(
        !featuredIds.includes(String(excluded._id)),
        `${excluded.email} must not be featured`
      );
    }
  });

  it("own mid/low sellers, when present, carry accurate counts in order", async () => {
    const { body } = await req("GET", "/api/sellers/featured");
    const byId = Object.fromEntries(body.data.map((s) => [s.id, s]));
    const mid = byId[String(ids.mid._id)];
    const low = byId[String(ids.low._id)];
    if (mid) assert.equal(mid.approvedProductCount, 3);
    if (low) assert.equal(low.approvedProductCount, 1);
    if (mid && low) {
      assert.ok(
        body.data.indexOf(mid) < body.data.indexOf(low),
        "higher approved count ranks first"
      );
    }
  });

  it("featured entries expose no private user fields", async () => {
    const { body } = await req("GET", "/api/sellers/featured");
    for (const entry of body.data) {
      assert.deepEqual(Object.keys(entry).sort(), [
        "approvedProductCount",
        "bio",
        "id",
        "image",
        "name",
      ]);
      for (const forbidden of ["email", "phone", "status", "password"]) {
        assert.equal(forbidden in entry, false, `${forbidden} not exposed`);
      }
    }
  });
});

describe("blocked seller public invisibility", () => {
  it("blocked seller profile returns 404 without revealing status", async () => {
    const { status, body } = await req("GET", `/api/sellers/${ids.blocked._id}`);
    assert.equal(status, 404);
    assert.doesNotMatch(body.message, /blocked/i);
  });

  it("active seller profile still returns 200", async () => {
    const { status, body } = await req("GET", `/api/sellers/${ids.top._id}`);
    assert.equal(status, 200);
    assert.equal(body.data.seller.approvedProductCount, 6);
    assert.equal(body.data.products.length, 6);
  });

  it("blocked seller products are excluded from the public list", async () => {
    const { status, body } = await req(
      "GET",
      `/api/products?search=${encodeURIComponent("Phase9 Blocked Product")}`
    );
    assert.equal(status, 200);
    assert.ok(
      !body.data.some((p) => p.id === blockedProductId),
      "blocked product absent from search results"
    );
    assert.equal(
      body.data.filter((p) => p.sellerId === String(ids.blocked._id)).length,
      0
    );
  });

  it("blocked seller products are excluded from featured and trending", async () => {
    for (const path of ["/api/products/featured", "/api/products/trending"]) {
      const { status, body } = await req("GET", path);
      assert.equal(status, 200, path);
      assert.ok(
        !body.data.some((p) => p.id === blockedProductId),
        `${path} excludes blocked product`
      );
      assert.ok(
        !body.data.some((p) => p.sellerId === String(ids.blocked._id)),
        `${path} excludes blocked seller products`
      );
    }
  });

  it("blocked seller product detail returns 404", async () => {
    const { status } = await req("GET", `/api/products/${blockedProductId}`);
    assert.equal(status, 404);
  });

  it("active seller product detail still returns 200 with sellerId", async () => {
    const topDoc = await db
      .collection("products")
      .findOne({ name: "Phase9 Top Product 1" });
    const { status, body } = await req("GET", `/api/products/${topDoc._id}`);
    assert.equal(status, 200);
    assert.equal(body.data.sellerId, String(ids.top._id));
  });
});
