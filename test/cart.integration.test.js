import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for the buyer cart API. Runs the real Express
// app in-process against the real (pixelmart) database, with a
// local test JWKS server issuing Ed25519 tokens for disposable
// test users inserted directly into the Better Auth collections.
// All test users, products, and carts are deleted in after().

const KID = "phase11-test-key";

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
  buyer1: `phase11.buyer1.${stamp}@example.com`,
  buyer2: `phase11.buyer2.${stamp}@example.com`,
  seller: `phase11.seller.${stamp}@example.com`,
  blockedSeller: `phase11.blockedseller.${stamp}@example.com`,
  toggleSeller: `phase11.toggleseller.${stamp}@example.com`,
  admin: `phase11.admin.${stamp}@example.com`,
  blockedBuyer: `phase11.blockedbuyer.${stamp}@example.com`,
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

let slugCounter = 0;
function makeProduct(seller, name, status, overrides = {}) {
  slugCounter += 1;
  const createdAt = new Date(Date.now() - slugCounter * 60 * 1000);
  return {
    name,
    slug: `phase11-${slugCounter}-${stamp}`,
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
    status,
    rejectionReason: null,
    archivedAt: status === "archived" ? createdAt : null,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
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
    makeUser("Phase11 Buyer One", emails.buyer1, "buyer"),
    makeUser("Phase11 Buyer Two", emails.buyer2, "buyer"),
    makeUser("Phase11 Seller", emails.seller, "seller"),
    makeUser("Phase11 Blocked Seller", emails.blockedSeller, "seller", {
      status: "blocked",
    }),
    makeUser("Phase11 Toggle Seller", emails.toggleSeller, "seller"),
    makeUser("Phase11 Admin", emails.admin, "admin"),
    makeUser("Phase11 Blocked Buyer", emails.blockedBuyer, "buyer", {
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
    blockedSeller: byEmail[emails.blockedSeller],
    toggleSeller: byEmail[emails.toggleSeller],
    admin: byEmail[emails.admin],
    blockedBuyer: byEmail[emails.blockedBuyer],
  };

  const docs = [
    makeProduct(users.seller, "Phase11 Approved", "approved"),
    makeProduct(users.seller, "Phase11 Discounted", "approved", {
      regularPrice: 49,
      discountPrice: 29.5,
      finalPrice: 29.5,
    }),
    makeProduct(users.seller, "Phase11 Pending", "pending"),
    makeProduct(users.seller, "Phase11 Archived", "archived"),
    makeProduct(users.blockedSeller, "Phase11 Blocked Seller Product", "approved"),
    makeProduct(users.toggleSeller, "Phase11 Toggle Product", "approved", {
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
    approved: byName["Phase11 Approved"],
    discounted: byName["Phase11 Discounted"],
    pending: byName["Phase11 Pending"],
    archived: byName["Phase11 Archived"],
    blockedSellerProduct: byName["Phase11 Blocked Seller Product"],
    toggle: byName["Phase11 Toggle Product"],
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    const buyerIds = [users.buyer1._id, users.buyer2._id, users.blockedBuyer._id];
    await db.collection("carts").deleteMany({ buyerId: { $in: buyerIds } });
    await db
      .collection("products")
      .deleteMany({ slug: new RegExp(`^phase11-\\d+-${stamp}$`) });
    await db
      .collection("user")
      .deleteMany({ _id: { $in: Object.values(users).map((u) => u._id) } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("cart authorization", () => {
  it("anonymous gets 401; seller/admin/blocked get 403", async () => {
    assert.equal((await req("GET", "/api/cart", {})).status, 401);
    assert.equal(
      (await req("GET", "/api/cart", { token: await tokenFor(users.seller) })).status,
      403
    );
    assert.equal(
      (await req("GET", "/api/cart", { token: await tokenFor(users.admin) })).status,
      403
    );
    const blocked = await req("GET", "/api/cart", {
      token: await tokenFor(users.blockedBuyer),
    });
    assert.equal(blocked.status, 403);
    assert.match(blocked.body.message, /blocked/i);
  });

  it("empty cart returns the stable empty shape", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("GET", "/api/cart", { token });
    assert.equal(status, 200);
    assert.deepEqual(body.data.items, []);
    assert.equal(body.data.totalAmount, 0);
    assert.equal(body.data.itemCount, 0);
    assert.equal(body.data.availableItemCount, 0);
    assert.equal(body.data.buyerId, String(users.buyer1._id));
  });
});

describe("add items", () => {
  it("validation: malformed ids and extra fields 400", async () => {
    const token = await tokenFor(users.buyer1);
    for (const body of [
      {},
      { productId: "abc" },
      { productId: 42 },
      { productId: String(products.approved._id), price: 1 },
      { productId: String(products.approved._id), sellerId: String(users.seller._id) },
      { productId: String(products.approved._id), buyerId: String(users.buyer2._id) },
    ]) {
      const { status } = await req("POST", "/api/cart/items", { token, body });
      assert.equal(status, 400, JSON.stringify(body).slice(0, 70));
    }
  });

  it("missing product 404; pending/archived/blocked-seller products 409", async () => {
    const token = await tokenFor(users.buyer1);
    const missing = await req("POST", "/api/cart/items", {
      token,
      body: { productId: "0123456789abcdef01234567" },
    });
    assert.equal(missing.status, 404);

    for (const product of [
      products.pending,
      products.archived,
      products.blockedSellerProduct,
    ]) {
      const { status } = await req("POST", "/api/cart/items", {
        token,
        body: { productId: String(product._id) },
      });
      assert.equal(status, 409, product.name);
    }
  });

  it("adds an approved product with live server price; duplicate 409", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("POST", "/api/cart/items", {
      token,
      body: { productId: String(products.approved._id) },
    });
    assert.equal(status, 201);
    assert.equal(body.data.itemCount, 1);
    assert.equal(body.data.totalAmount, 29);
    const item = body.data.items[0];
    assert.equal(item.available, true);
    assert.equal(item.product.finalPrice, 29);
    assert.equal(item.product.sellerId, String(users.seller._id));

    const dup = await req("POST", "/api/cart/items", {
      token,
      body: { productId: String(products.approved._id) },
    });
    assert.equal(dup.status, 409);
  });

  it("adds a discounted product using the server-owned finalPrice", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("POST", "/api/cart/items", {
      token,
      body: { productId: String(products.discounted._id) },
    });
    assert.equal(status, 201);
    assert.equal(body.data.totalAmount, 58.5);
  });

  it("GET cart recomputes prices live (stored prices are never trusted)", async () => {
    await db
      .collection("products")
      .updateOne(
        { _id: products.discounted._id },
        { $set: { finalPrice: 10 } }
      );
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("GET", "/api/cart", { token });
    assert.equal(status, 200);
    assert.equal(body.data.totalAmount, 39);
    const discounted = body.data.items.find(
      (i) => i.productId === String(products.discounted._id)
    );
    assert.equal(discounted.product.finalPrice, 10);
  });
});

describe("remove items and isolation", () => {
  it("buyer2 sees an empty cart; removing buyer1's item 404s", async () => {
    const token2 = await tokenFor(users.buyer2);
    const cart2 = await req("GET", "/api/cart", { token: token2 });
    assert.equal(cart2.body.data.itemCount, 0);

    const del = await req(
      "DELETE",
      `/api/cart/items/${products.approved._id}`,
      { token: token2 }
    );
    assert.equal(del.status, 404);
  });

  it("malformed product id on delete 400; missing item 404", async () => {
    const token = await tokenFor(users.buyer1);
    assert.equal(
      (await req("DELETE", "/api/cart/items/abc", { token })).status,
      400
    );
    assert.equal(
      (
        await req("DELETE", `/api/cart/items/${products.toggle._id}`, {
          token,
        })
      ).status,
      404
    );
  });

  it("remove succeeds and returns the updated cart", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req(
      "DELETE",
      `/api/cart/items/${products.discounted._id}`,
      { token }
    );
    assert.equal(status, 200);
    assert.equal(body.data.itemCount, 1);
    assert.equal(body.data.totalAmount, 29);
    assert.ok(
      !body.data.items.some((i) => i.productId === String(products.discounted._id))
    );
  });
});

describe("live availability marking", () => {
  it("items become unavailable when archived or seller blocked, and recover", async () => {
    const token = await tokenFor(users.buyer2);
    const added = await req("POST", "/api/cart/items", {
      token,
      body: { productId: String(products.toggle._id) },
    });
    assert.equal(added.status, 201);
    assert.equal(added.body.data.items[0].available, true);
    assert.equal(added.body.data.totalAmount, 10);

    // Archive the product -> unavailable, excluded from total.
    await db
      .collection("products")
      .updateOne(
        { _id: products.toggle._id },
        { $set: { status: "archived" } }
      );
    let cart = await req("GET", "/api/cart", { token });
    assert.equal(cart.body.data.items[0].available, false);
    assert.equal(cart.body.data.items[0].product, null);
    assert.equal(cart.body.data.totalAmount, 0);
    assert.equal(cart.body.data.availableItemCount, 0);
    assert.equal(cart.body.data.itemCount, 1);

    // Restore product, block its seller -> still unavailable.
    await db
      .collection("products")
      .updateOne(
        { _id: products.toggle._id },
        { $set: { status: "approved" } }
      );
    await db
      .collection("user")
      .updateOne(
        { _id: users.toggleSeller._id },
        { $set: { status: "blocked" } }
      );
    cart = await req("GET", "/api/cart", { token });
    assert.equal(cart.body.data.items[0].available, false);
    assert.equal(cart.body.data.totalAmount, 0);

    // Unblock seller -> available again with live price.
    await db
      .collection("user")
      .updateOne(
        { _id: users.toggleSeller._id },
        { $set: { status: "active" } }
      );
    cart = await req("GET", "/api/cart", { token });
    assert.equal(cart.body.data.items[0].available, true);
    assert.equal(cart.body.data.totalAmount, 10);
  });

  it("blocked sellers' products cannot be added even while approved", async () => {
    const token = await tokenFor(users.buyer2);
    const { status } = await req("POST", "/api/cart/items", {
      token,
      body: { productId: String(products.blockedSellerProduct._id) },
    });
    assert.equal(status, 409);
  });
});
