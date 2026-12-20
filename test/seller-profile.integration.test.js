import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";

// Integration tests for the public seller profile endpoint. Runs
// the real Express app in-process against the real (pixelmart)
// database with disposable users/products inserted directly and
// deleted in after(). The endpoint is public, so no tokens are
// needed; serialization privacy is asserted explicitly.

let appServer;
let base;
let db;
let closeDB;
let ids = {};
let productIds = [];

const stamp = Date.now();
const emails = {
  seller: `phase8.seller.${stamp}@example.com`,
  buyer: `phase8.buyer.${stamp}@example.com`,
  admin: `phase8.admin.${stamp}@example.com`,
};

async function req(method, path) {
  const res = await fetch(base + path, { method });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

function makeProduct(seller, name, status, daysAgo) {
  const createdAt = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  return {
    name,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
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
    rejectionReason: status === "rejected" ? "Needs work" : null,
    archivedAt: status === "archived" ? createdAt : null,
    createdAt,
    updatedAt: createdAt,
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
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase8 Seller", emails.seller, "seller", {
      image: "https://example.com/seller-avatar.jpg",
      bio: "Maker of disposable UI kits.",
      phone: "+1 555 010 2030",
    }),
    makeUser("Phase8 Buyer", emails.buyer, "buyer"),
    makeUser("Phase8 Admin", emails.admin, "admin"),
  ]);
  const byEmail = {};
  for (const insertedId of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: insertedId });
    byEmail[doc.email] = doc;
  }
  ids = {
    seller: byEmail[emails.seller],
    buyer: byEmail[emails.buyer],
    admin: byEmail[emails.admin],
  };

  const products = await db.collection("products").insertMany([
    makeProduct(ids.seller, "Phase8 Approved One", "approved", 1),
    makeProduct(ids.seller, "Phase8 Approved Two", "approved", 2),
    makeProduct(ids.seller, "Phase8 Pending One", "pending", 1),
    makeProduct(ids.seller, "Phase8 Rejected One", "rejected", 1),
    makeProduct(ids.seller, "Phase8 Archived One", "archived", 1),
  ]);
  productIds = Object.values(products.insertedIds);

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    await db
      .collection("products")
      .deleteMany({ _id: { $in: productIds } });
    await db
      .collection("user")
      .deleteMany({ _id: { $in: Object.values(ids).map((u) => u._id) } });
  } finally {
    appServer?.close();
    await closeDB?.();
  }
});

describe("public seller profile", () => {
  it("returns allowlisted seller fields and approved products only", async () => {
    const { status, body } = await req("GET", `/api/sellers/${ids.seller._id}`);
    assert.equal(status, 200);
    assert.equal(body.success, true);

    const { seller, products } = body.data;
    assert.equal(seller.id, String(ids.seller._id));
    assert.equal(seller.name, "Phase8 Seller");
    assert.equal(seller.image, "https://example.com/seller-avatar.jpg");
    assert.equal(seller.bio, "Maker of disposable UI kits.");
    assert.equal(seller.approvedProductCount, 2);

    // Private fields must never be exposed.
    for (const forbidden of [
      "email",
      "phone",
      "status",
      "emailVerified",
      "createdAt",
      "updatedAt",
      "password",
    ]) {
      assert.equal(forbidden in seller, false, `${forbidden} not exposed`);
    }

    assert.equal(products.length, 2);
    assert.deepEqual(
      products.map((p) => p.name),
      ["Phase8 Approved One", "Phase8 Approved Two"]
    );
    for (const product of products) {
      assert.equal(product.sellerId, String(ids.seller._id));
      assert.equal("rejectionReason" in product, false);
      assert.equal("status" in product, false);
    }
  });

  it("non-seller accounts return 404", async () => {
    for (const user of [ids.buyer, ids.admin]) {
      const { status } = await req("GET", `/api/sellers/${user._id}`);
      assert.equal(status, 404, `role=${user.role}`);
    }
  });

  it("missing seller returns 404", async () => {
    const { status } = await req(
      "GET",
      "/api/sellers/0123456789abcdef01234567"
    );
    assert.equal(status, 404);
  });

  it("malformed ids return 400", async () => {
    for (const bad of ["abc", "not-an-object-id", "zzzzzzzzzzzzzzzzzzzzzzzz"]) {
      const { status } = await req("GET", `/api/sellers/${bad}`);
      assert.equal(status, 400, `id=${bad}`);
    }
  });

  it("public product serialization includes sellerId for profile links", async () => {
    const approved = await db
      .collection("products")
      .findOne({ _id: productIds[0] });
    const { status, body } = await req("GET", `/api/products/${approved._id}`);
    assert.equal(status, 200);
    assert.equal(body.data.sellerId, String(ids.seller._id));
    assert.equal(body.data.sellerName, "Phase8 Seller");
  });
});
