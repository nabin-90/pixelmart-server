import assert from "node:assert/strict";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { unlink, writeFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";

import { GridFSBucket, ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for mandatory private digital-file upload
// (MongoDB GridFS). Runs the real Express app in-process against
// the real (pixelmart) database with a local test JWKS server and
// disposable users/products/files, all deleted in after().

const KID = "phase13-test-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let users = {};
let productIds = {};
let bucket;

const stamp = Date.now();
const emails = {
  seller1: `phase13.seller1.${stamp}@example.com`,
  seller2: `phase13.seller2.${stamp}@example.com`,
  buyer: `phase13.buyer.${stamp}@example.com`,
  admin: `phase13.admin.${stamp}@example.com`,
};

const ZIP_BYTES = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.alloc(128, 7),
]);
const PDF_BYTES = Buffer.from("%PDF-1.7\n%fake-pdf-content");
const EXE_BYTES = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 1, 2, 3]);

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
  return { status: res.status, body: data, text: JSON.stringify(data) };
}

async function upload(productId, { token, filename, contentType, bytes }) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: contentType }), filename);
  const res = await fetch(base + `/api/seller/products/${productId}/file`, {
    method: "POST",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data, text: JSON.stringify(data) };
}

async function createProduct(token, name) {
  const category = await db.collection("categories").findOne({ slug: "ui-kits" });
  const { status, body } = await req("POST", "/api/seller/products", {
    token,
    body: {
      name,
      shortDescription: "Test product",
      description: "Test product full description",
      categoryId: String(category._id),
      thumbnail: "https://example.com/thumb.jpg",
      previewImages: [],
      regularPrice: 49,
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

async function gridfsCountForProduct(productId) {
  const files = await bucket
    .find({ "metadata.productId": String(productId) })
    .toArray();
  return files;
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
  const makeUser = (name, email, role) => ({
    name,
    email,
    emailVerified: false,
    image: "https://example.com/avatar.jpg",
    role,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase13 Seller One", emails.seller1, "seller"),
    makeUser("Phase13 Seller Two", emails.seller2, "seller"),
    makeUser("Phase13 Buyer", emails.buyer, "buyer"),
    makeUser("Phase13 Admin", emails.admin, "admin"),
  ]);
  const byEmail = {};
  for (const id of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: id });
    byEmail[doc.email] = doc;
  }
  users = {
    seller1: byEmail[emails.seller1],
    seller2: byEmail[emails.seller2],
    buyer: byEmail[emails.buyer],
    admin: byEmail[emails.admin],
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    const allProductIds = Object.values(productIds);
    for (const productId of allProductIds) {
      const files = await bucket
        .find({ "metadata.productId": String(productId) })
        .toArray();
      for (const file of files) {
        await bucket.delete(file._id).catch(() => {});
      }
    }
    await db
      .collection("products")
      .deleteMany({ _id: { $in: allProductIds.map((id) => new ObjectId(id)) } });
    await db
      .collection("user")
      .deleteMany({ _id: { $in: Object.values(users).map((u) => u._id) } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("upload authorization", () => {
  it("guest upload is rejected (401)", async () => {
    const token = await tokenFor(users.seller1);
    const productId = await createProduct(token, "Phase13 Auth Product");
    productIds.auth = productId;
    const { status } = await upload(productId, {
      filename: "kit.zip",
      contentType: "application/zip",
      bytes: ZIP_BYTES,
    });
    assert.equal(status, 401);
  });

  it("buyer and admin uploads are rejected (403)", async () => {
    const buyerToken = await tokenFor(users.buyer);
    const adminToken = await tokenFor(users.admin);
    for (const token of [buyerToken, adminToken]) {
      const { status } = await upload(productIds.auth, {
        token,
        filename: "kit.zip",
        contentType: "application/zip",
        bytes: ZIP_BYTES,
      });
      assert.equal(status, 403);
    }
  });

  it("another seller cannot upload to someone else's product (403)", async () => {
    const token = await tokenFor(users.seller2);
    const { status } = await upload(productIds.auth, {
      token,
      filename: "kit.zip",
      contentType: "application/zip",
      bytes: ZIP_BYTES,
    });
    assert.equal(status, 403);
  });

  it("missing file field returns 400", async () => {
    const token = await tokenFor(users.seller1);
    const form = new FormData();
    form.append("note", "no file here");
    const res = await fetch(base + `/api/seller/products/${productIds.auth}/file`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    await res.text();
    assert.equal(res.status, 400);
  });
});

describe("valid upload and metadata", () => {
  it("valid zip upload stores privately, syncs legacy fields, leaks no fileId", async () => {
    const token = await tokenFor(users.seller1);
    const { status, body, text } = await upload(productIds.auth, {
      token,
      filename: "my-kit.ZIP",
      contentType: "application/zip",
      bytes: ZIP_BYTES,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.data.hasDigitalFile, true);
    assert.equal(body.data.fileType, "ZIP");
    assert.equal(body.data.fileSize, ZIP_BYTES.length);
    assert.equal(body.data.digitalFile.originalName, "my-kit.ZIP");
    assert.equal(body.data.digitalFile.mimeType, "application/zip");
    assert.equal(body.data.digitalFile.sizeBytes, ZIP_BYTES.length);
    assert.ok(body.data.digitalFile.uploadedAt);
    assert.equal("fileId" in body.data.digitalFile, false);

    const doc = await db
      .collection("products")
      .findOne({ _id: new ObjectId(productIds.auth) });
    assert.ok(doc.digitalFile.fileId);
    assert.ok(!text.includes(String(doc.digitalFile.fileId)));

    const files = await gridfsCountForProduct(productIds.auth);
    assert.equal(files.length, 1);
    assert.equal(files[0].length, ZIP_BYTES.length);
  });
});

describe("upload validation", () => {
  it("unsupported extension, MIME mismatch and bad signature return 400", async () => {
    const token = await tokenFor(users.seller1);
    const cases = [
      { filename: "evil.exe", contentType: "application/octet-stream", bytes: EXE_BYTES },
      { filename: "kit.zip", contentType: "text/plain", bytes: ZIP_BYTES },
      { filename: "kit.zip", contentType: "application/zip", bytes: PDF_BYTES },
      { filename: "doc.pdf", contentType: "application/pdf", bytes: ZIP_BYTES },
    ];
    for (const c of cases) {
      const { status } = await upload(productIds.auth, { token, ...c });
      assert.equal(status, 400, c.filename);
    }
    // Nothing extra was stored by the rejected attempts.
    assert.equal((await gridfsCountForProduct(productIds.auth)).length, 1);
  });

  it("oversized files are rejected by the service validator (413)", async () => {
    const { attachDigitalFile, MAX_FILE_SIZE_BYTES } = await import(
      "../src/services/product-file.service.js"
    );
    const product = await db
      .collection("products")
      .findOne({ _id: new ObjectId(productIds.auth) });
    const tempPath = path.join(tmpdir(), `phase13-oversized-${stamp}.bin`);
    await writeFile(tempPath, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    try {
      await assert.rejects(
        attachDigitalFile(product, {
          tempPath,
          originalName: "big.zip",
          mimeType: "application/zip",
          sizeBytes: MAX_FILE_SIZE_BYTES + 1,
        }),
        (err) => err.statusCode === 413
      );
    } finally {
      await unlink(tempPath).catch(() => {});
    }
  });
});

describe("storage/database failure consistency", () => {
  it("storage failure returns 502 and leaves product metadata unchanged", async () => {
    const { attachDigitalFile } = await import(
      "../src/services/product-file.service.js"
    );
    const token = await tokenFor(users.seller1);
    const failedId = await createProduct(token, "Phase13 Storage Failure");
    productIds.storageFailure = failedId;
    const product = await db
      .collection("products")
      .findOne({ _id: new ObjectId(failedId) });

    const tempPath = path.join(tmpdir(), `phase13-storefail-${stamp}.zip`);
    await writeFile(tempPath, ZIP_BYTES);
    try {
      await assert.rejects(
        attachDigitalFile(
          product,
          {
            tempPath,
            originalName: "kit.zip",
            mimeType: "application/zip",
            sizeBytes: ZIP_BYTES.length,
          },
          {
            storeFile: async () => {
              throw new Error("gridfs unavailable");
            },
          }
        ),
        (err) => err.statusCode === 502
      );
    } finally {
      await unlink(tempPath).catch(() => {});
    }
    const after = await db
      .collection("products")
      .findOne({ _id: new ObjectId(failedId) });
    assert.equal(after.digitalFile ?? null, null);
  });

  it("database update failure deletes the newly uploaded GridFS file", async () => {
    const { attachDigitalFile } = await import(
      "../src/services/product-file.service.js"
    );
    const token = await tokenFor(users.seller1);
    const doomedId = await createProduct(token, "Phase13 Cleanup Product");
    productIds.cleanup = doomedId;
    const product = await db
      .collection("products")
      .findOne({ _id: new ObjectId(doomedId) });

    const tempPath = path.join(tmpdir(), `phase13-cleanup-${stamp}.zip`);
    await writeFile(tempPath, ZIP_BYTES);
    const before = (await gridfsCountForProduct(doomedId)).length;
    try {
      await assert.rejects(
        attachDigitalFile(
          product,
          {
            tempPath,
            originalName: "kit.zip",
            mimeType: "application/zip",
            sizeBytes: ZIP_BYTES.length,
          },
          {
            updateProductFileMetadata: async () => {
              throw new Error("db write failed");
            },
          }
        ),
        (err) => err.message === "db write failed"
      );
    } finally {
      await unlink(tempPath).catch(() => {});
    }
    assert.equal((await gridfsCountForProduct(doomedId)).length, before);
    const after = await db
      .collection("products")
      .findOne({ _id: new ObjectId(doomedId) });
    assert.equal(after.digitalFile ?? null, null);
  });
});

describe("replacement and approval gate", () => {
  it("replacement swaps metadata, syncs fields and deletes the old file", async () => {
    const token = await tokenFor(users.seller2);
    const productId = await createProduct(token, "Phase13 Replace Product");
    productIds.replace = productId;

    const first = await upload(productId, {
      token,
      filename: "v1.zip",
      contentType: "application/zip",
      bytes: ZIP_BYTES,
    });
    assert.equal(first.status, 200);
    const firstFileId = (
      await db.collection("products").findOne({ _id: new ObjectId(productId) })
    ).digitalFile.fileId;

    const second = await upload(productId, {
      token,
      filename: "guide.pdf",
      contentType: "application/pdf",
      bytes: PDF_BYTES,
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.data.digitalFile.originalName, "guide.pdf");
    assert.equal(second.body.data.digitalFile.mimeType, "application/pdf");
    assert.equal(second.body.data.fileType, "PDF");
    assert.equal(second.body.data.fileSize, PDF_BYTES.length);

    const files = await gridfsCountForProduct(productId);
    assert.equal(files.length, 1);
    assert.notEqual(String(files[0]._id), String(firstFileId));
    assert.equal(await bucket.find({ _id: firstFileId }).next(), null);
  });

  it("approval without a file is 409; after upload it succeeds and public view hides fileId", async () => {
    const sellerToken = await tokenFor(users.seller1);
    const adminToken = await tokenFor(users.admin);
    const productId = await createProduct(sellerToken, "Phase13 Gate Product");
    productIds.gate = productId;

    const blocked = await req(
      "PATCH",
      `/api/admin/products/${productId}/approve`,
      { token: adminToken, body: {} }
    );
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.message, /digital file/i);

    const up = await upload(productId, {
      token: sellerToken,
      filename: "gate.zip",
      contentType: "application/zip",
      bytes: ZIP_BYTES,
    });
    assert.equal(up.status, 200);

    const approved = await req(
      "PATCH",
      `/api/admin/products/${productId}/approve`,
      { token: adminToken, body: {} }
    );
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.data.status, "approved");
    assert.equal(approved.body.data.hasDigitalFile, true);
    assert.equal("fileId" in (approved.body.data.digitalFile || {}), false);

    const pub = await req("GET", `/api/products/${productId}`, {});
    assert.equal(pub.status, 200);
    assert.equal(pub.body.data.hasDigitalFile, true);
    assert.equal("digitalFile" in pub.body.data, false);
    const stored = await db
      .collection("products")
      .findOne({ _id: new ObjectId(productId) });
    assert.ok(!pub.text.includes(String(stored.digitalFile.fileId)));
  });
});
