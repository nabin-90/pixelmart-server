import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { GridFSBucket, ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for secure paid-order digital downloads from
// GridFS. Runs the real Express app in-process against the real
// (pixelmart) database with a local test JWKS server. Files are
// uploaded through the real seller upload endpoint; orders are
// inserted directly with paid snapshots. All fixtures (users,
// products, orders, GridFS files) are deleted in after().

const KID = "phase13-download-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let bucket;
let users = {};
let products = {};
let orders = {};

const stamp = Date.now();
const emails = {
  buyer1: `phase13dl.buyer1.${stamp}@example.com`,
  buyer2: `phase13dl.buyer2.${stamp}@example.com`,
  seller: `phase13dl.seller.${stamp}@example.com`,
  admin: `phase13dl.admin.${stamp}@example.com`,
  blockedBuyer: `phase13dl.blocked.${stamp}@example.com`,
};

const ZIP_BYTES = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.alloc(256, 9),
]);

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

async function download(orderId, productId, token) {
  const res = await fetch(
    base + `/api/orders/${orderId}/download/${productId}`,
    {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }
  );
  const buffer = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buffer, headers: res.headers, text: buffer.toString("latin1") };
}

async function uploadFile(productId, token, filename, bytes, contentType = "application/zip") {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: contentType }), filename);
  const res = await fetch(base + `/api/seller/products/${productId}/file`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

async function createProductViaApi(token, name) {
  const category = await db.collection("categories").findOne({ slug: "ui-kits" });
  const { status, body } = await req("POST", "/api/seller/products", {
    token,
    body: {
      name,
      shortDescription: "Download test product",
      description: "Download test product full description",
      categoryId: String(category._id),
      thumbnail: "https://example.com/thumb.jpg",
      previewImages: [],
      regularPrice: 29,
      discountPrice: null,
      tags: ["test"],
      software: "Figma",
      fileType: "ZIP",
      fileSize: 1024,
    },
  });
  assert.equal(status, 201, JSON.stringify(body));
  return body.data.id;
}

function makePaidOrder(buyer, product, seller, extra = {}) {
  const now = new Date();
  return {
    buyerId: buyer._id,
    items: [
      {
        productId: product._id,
        sellerId: seller._id,
        sellerName: seller.name,
        name: product.name,
        unitPrice: 29,
        regularPrice: 29,
        discountPrice: null,
      },
    ],
    totalAmount: 29,
    status: "paid",
    idempotencyKey: `seed-dl-${stamp}-${Math.random().toString(36).slice(2, 8)}`,
    payment: {
      provider: "stripe",
      sessionId: `cs_test_seed_${stamp}_${Math.random().toString(36).slice(2, 8)}`,
      sessionStatus: "complete",
      paymentIntentId: "pi_test_seed",
      paidAt: now,
    },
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
  bucket = new GridFSBucket(db, { bucketName: "product_files" });

  const categoryService = await import("../src/services/category.service.js");
  await categoryService.seedCategories();

  const now = new Date();
  const makeUser = (name, email, role, extra = {}) => ({
    name,
    email,
    emailVerified: false,
    image: "https://example.com/avatar.jpg",
    role,
    status: "active",
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase13DL Buyer One", emails.buyer1, "buyer"),
    makeUser("Phase13DL Buyer Two", emails.buyer2, "buyer"),
    makeUser("Phase13DL Seller", emails.seller, "seller"),
    makeUser("Phase13DL Admin", emails.admin, "admin"),
    makeUser("Phase13DL Blocked Buyer", emails.blockedBuyer, "buyer", {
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
    admin: byEmail[emails.admin],
    blockedBuyer: byEmail[emails.blockedBuyer],
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;

  // Products via the real API + real GridFS upload for the main one.
  const sellerToken = await tokenFor(users.seller);
  const mainId = await createProductViaApi(sellerToken, "Phase13DL Main Product");
  const up = await uploadFile(mainId, sellerToken, "phase13dl-kit.zip", ZIP_BYTES);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const noFileId = await createProductViaApi(sellerToken, "Phase13DL NoFile Product");
  const missingGridFsId = await createProductViaApi(sellerToken, "Phase13DL MissingFile Product");
  await db.collection("products").updateOne(
    { _id: new ObjectId(missingGridFsId) },
    {
      $set: {
        digitalFile: {
          fileId: new ObjectId(),
          originalName: "ghost.zip",
          mimeType: "application/zip",
          sizeBytes: 10,
          uploadedAt: now,
        },
      },
    }
  );
  // Approve main product so it is publicly listed (download uses the
  // paid snapshot regardless, but keep the fixture realistic).
  await db
    .collection("products")
    .updateOne({ _id: new ObjectId(mainId) }, { $set: { status: "approved" } });

  const productDocs = {};
  for (const [key, id] of Object.entries({
    main: mainId,
    noFile: noFileId,
    missingGridFs: missingGridFsId,
  })) {
    productDocs[key] = await db.collection("products").findOne({ _id: new ObjectId(id) });
  }
  products = productDocs;

  const orderDocs = [
    makePaidOrder(users.buyer1, products.main, users.seller),
    makePaidOrder(users.buyer1, products.main, users.seller, {
      status: "pending_payment",
      idempotencyKey: `seed-dl-pending-${stamp}`,
      payment: {
        provider: "stripe",
        sessionId: "cs_test_pending",
        sessionStatus: "open",
        paymentIntentId: null,
        paidAt: null,
      },
    }),
    makePaidOrder(users.buyer1, products.noFile, users.seller),
    makePaidOrder(users.buyer1, products.missingGridFs, users.seller),
    makePaidOrder(users.blockedBuyer, products.main, users.seller),
  ];
  const insertedOrders = await db.collection("orders").insertMany(orderDocs);
  const insertedList = [];
  for (const id of Object.values(insertedOrders.insertedIds)) {
    insertedList.push(await db.collection("orders").findOne({ _id: id }));
  }
  orders = {
    paid: insertedList[0],
    pending: insertedList[1],
    noFile: insertedList[2],
    missingGridFs: insertedList[3],
    blockedBuyerPaid: insertedList[4],
  };

});

after(async () => {
  try {
    const productIds = Object.values(products).map((p) => p._id);
    for (const product of Object.values(products)) {
      const files = await bucket
        .find({ "metadata.productId": String(product._id) })
        .toArray();
      for (const file of files) {
        await bucket.delete(file._id).catch(() => {});
      }
    }
    await db
      .collection("orders")
      .deleteMany({ buyerId: { $in: Object.values(users).map((u) => u._id) } });
    await db
      .collection("products")
      .deleteMany({ _id: { $in: productIds } });
    await db
      .collection("user")
      .deleteMany({ _id: { $in: Object.values(users).map((u) => u._id) } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("download authorization", () => {
  it("guest gets 401", async () => {
    const { status } = await download(orders.paid._id, products.main._id, null);
    assert.equal(status, 401);
  });

  it("seller and admin tokens get 403", async () => {
    for (const user of [users.seller, users.admin]) {
      const { status } = await download(
        orders.paid._id,
        products.main._id,
        await tokenFor(user)
      );
      assert.equal(status, 403);
    }
  });

  it("blocked buyer gets 403 even with a paid order", async () => {
    const { status } = await download(
      orders.blockedBuyerPaid._id,
      products.main._id,
      await tokenFor(users.blockedBuyer)
    );
    assert.equal(status, 403);
  });

  it("another buyer's order is 404", async () => {
    const { status } = await download(
      orders.paid._id,
      products.main._id,
      await tokenFor(users.buyer2)
    );
    assert.equal(status, 404);
  });

  it("malformed ids return 400", async () => {
    const token = await tokenFor(users.buyer1);
    assert.equal((await download("abc", products.main._id, token)).status, 400);
    assert.equal(
      (await download(orders.paid._id, "abc", token)).status,
      400
    );
  });
});

describe("entitlement rules", () => {
  it("unpaid order is denied (403)", async () => {
    const { status } = await download(
      orders.pending._id,
      products.main._id,
      await tokenFor(users.buyer1)
    );
    assert.equal(status, 403);
  });

  it("product not in the order snapshot is denied (404)", async () => {
    const { status } = await download(
      orders.paid._id,
      products.noFile._id,
      await tokenFor(users.buyer1)
    );
    assert.equal(status, 404);
  });

  it("product without digital file metadata returns 404", async () => {
    const { status } = await download(
      orders.noFile._id,
      products.noFile._id,
      await tokenFor(users.buyer1)
    );
    assert.equal(status, 404);
  });

  it("missing GridFS object returns 404 safely", async () => {
    const { status } = await download(
      orders.missingGridFs._id,
      products.missingGridFs._id,
      await tokenFor(users.buyer1)
    );
    assert.equal(status, 404);
  });
});

describe("successful download", () => {
  it("streams exact bytes with safe headers and no leaked identifiers", async () => {
    const { status, buffer, headers } = await download(
      orders.paid._id,
      products.main._id,
      await tokenFor(users.buyer1)
    );
    assert.equal(status, 200);
    assert.deepEqual(buffer, ZIP_BYTES);
    assert.equal(headers.get("content-type"), "application/zip");
    assert.match(
      headers.get("content-disposition") || "",
      /attachment; filename="phase13dl-kit\.zip"/
    );
    assert.equal(headers.get("x-content-type-options"), "nosniff");
    assert.match(headers.get("cache-control") || "", /no-store/);
    assert.equal(Number(headers.get("content-length")), ZIP_BYTES.length);
    const headerDump = JSON.stringify(Object.fromEntries(headers.entries()));
    assert.ok(!headerDump.includes(String(products.main.digitalFile.fileId)));
  });

  it("archived product remains downloadable from a paid order", async () => {
    await db
      .collection("products")
      .updateOne(
        { _id: products.main._id },
        { $set: { status: "archived" } }
      );
    const { status, buffer } = await download(
      orders.paid._id,
      products.main._id,
      await tokenFor(users.buyer1)
    );
    assert.equal(status, 200);
    assert.deepEqual(buffer, ZIP_BYTES);
  });
});
