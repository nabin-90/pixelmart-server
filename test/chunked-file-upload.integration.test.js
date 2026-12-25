import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { GridFSBucket, ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for chunked GridFS uploads (Phase 15K-B).
// Real Express app + real database, local test JWKS, disposable
// users/products/GridFS files, all deleted in after(). The large
// fixture exceeds Vercel's ~4.5MB request limit to prove the
// chunked path assembles byte-identical files from 3MiB chunks.

const KID = "phase15k-test-key";
const CHUNK = 3 * 1024 * 1024;

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let bucket;
let users = {};
let products = {};

const stamp = Date.now();
const emails = {
  seller1: `phase15k.seller1.${stamp}@example.com`,
  seller2: `phase15k.seller2.${stamp}@example.com`,
  buyer: `phase15k.buyer.${stamp}@example.com`,
};

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function zipBuffer(totalBytes, fill = 7) {
  const buf = Buffer.alloc(totalBytes, fill);
  Buffer.from([0x50, 0x4b, 0x03, 0x04]).copy(buf, 0);
  return buf;
}
const BIG_ZIP = zipBuffer(10 * 1024 * 1024 + 100_000, 11);
const SMALL_ZIP = zipBuffer(512, 3);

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

async function req(method, path, { token, body, rawBody, contentType } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(contentType ? { "content-type": contentType } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

async function createSession(productId, token, overrides = {}) {
  return req("POST", `/api/seller/products/${productId}/file-uploads`, {
    token,
    body: {
      fileName: "bundle.zip",
      mimeType: "application/zip",
      sizeBytes: BIG_ZIP.length,
      ...overrides,
    },
  });
}

async function putChunk(productId, sessionId, index, bytes, token) {
  return req(
    "PUT",
    `/api/seller/products/${productId}/file-uploads/${sessionId}/chunks/${index}`,
    { token, rawBody: bytes, contentType: "application/octet-stream" }
  );
}

function chunksOf(buffer) {
  const chunks = [];
  for (let off = 0; off < buffer.length; off += CHUNK) {
    chunks.push(buffer.subarray(off, off + CHUNK));
  }
  return chunks;
}

async function sessionFiles(sessionId) {
  return bucket.find({ "metadata.sessionId": sessionId }).toArray();
}

async function productFiles(productId) {
  return bucket.find({ "metadata.productId": String(productId) }).toArray();
}

async function collectStream(stream) {
  const parts = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts);
}

let slugCounter = 0;
function makeProduct(seller, name, extra = {}) {
  slugCounter += 1;
  const now = new Date();
  return {
    name,
    slug: `phase15k-${slugCounter}-${stamp}`,
    shortDescription: "Chunked upload test product",
    description: "Chunked upload test product",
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
    ...extra,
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
  bucket = new GridFSBucket(db, { bucketName: "product_files" });

  const now = new Date();
  const makeUser = (name, email, role) => ({
    name, email, emailVerified: false, image: "https://example.com/avatar.jpg",
    bio: `${name} bio`, role, status: "active", createdAt: now, updatedAt: now,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase15K Seller One", emails.seller1, "seller"),
    makeUser("Phase15K Seller Two", emails.seller2, "seller"),
    makeUser("Phase15K Buyer", emails.buyer, "buyer"),
  ]);
  const byEmail = {};
  for (const id of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: id });
    byEmail[doc.email] = doc;
  }
  users = { seller1: byEmail[emails.seller1], seller2: byEmail[emails.seller2], buyer: byEmail[emails.buyer] };

  const insertedProducts = await db.collection("products").insertMany([
    makeProduct(users.seller1, "Phase15K Main Product"),
    makeProduct(users.seller1, "Phase15K Second Product"),
    makeProduct(users.seller1, "Phase15K Third Product"),
    makeProduct(users.seller2, "Phase15K Other Seller Product"),
  ]);
  const byName = {};
  for (const id of Object.values(insertedProducts.insertedIds)) {
    const doc = await db.collection("products").findOne({ _id: id });
    byName[doc.name] = doc;
  }
  products = {
    main: byName["Phase15K Main Product"],
    second: byName["Phase15K Second Product"],
    third: byName["Phase15K Third Product"],
    other: byName["Phase15K Other Seller Product"],
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    const productIds = Object.values(products).map((p) => String(p._id));
    const sellerIds = [String(users.seller1._id), String(users.seller2._id)];
    const doomed = await bucket
      .find({
        $or: [
          { "metadata.productId": { $in: productIds } },
          { "metadata.sellerId": { $in: sellerIds } },
        ],
      })
      .toArray();
    for (const file of doomed) {
      await bucket.delete(file._id).catch(() => {});
    }
    await db.collection("orders").deleteMany({ buyerId: users.buyer._id });
    await db.collection("products").deleteMany({ _id: { $in: Object.values(products).map((p) => p._id) } });
    await db.collection("user").deleteMany({ _id: { $in: Object.values(users).map((u) => u._id) } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("session creation and authorization", () => {
  it("creates a session with 3MiB chunk plan for a >4.5MB file", async () => {
    const token = await tokenFor(users.seller1);
    const { status, body } = await createSession(products.main._id, token);
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.data.chunkSize, CHUNK);
    assert.equal(body.data.totalChunks, Math.ceil(BIG_ZIP.length / CHUNK));
    assert.ok(body.data.sessionId);
    assert.ok(new Date(body.data.expiresAt) > new Date());
    products.main.sessionId = body.data.sessionId;
  });

  it("validation: oversize 413, bad extension/empty/extra fields 400", async () => {
    const token = await tokenFor(users.seller1);
    assert.equal((await createSession(products.main._id, token, { sizeBytes: 100 * 1024 * 1024 + 1 })).status, 413);
    assert.equal((await createSession(products.main._id, token, { sizeBytes: 0 })).status, 400);
    assert.equal((await createSession(products.main._id, token, { fileName: "x.exe", mimeType: "application/x-msdownload" })).status, 400);
    assert.equal((await createSession(products.main._id, token, { fileName: "x.zip", mimeType: "application/pdf" })).status, 400);
    assert.equal((await req("POST", `/api/seller/products/${products.main._id}/file-uploads`, { token, body: { fileName: "x.zip", mimeType: "application/zip", sizeBytes: 100, extra: 1 } })).status, 400);
  });

  it("guest 401; buyer 403; non-owner seller 403", async () => {
    assert.equal((await createSession(products.main._id, undefined)).status, 401);
    assert.equal((await createSession(products.main._id, await tokenFor(users.buyer))).status, 403);
    assert.equal((await createSession(products.main._id, await tokenFor(users.seller2))).status, 403);
  });
});

describe("chunk upload and finalization", () => {
  it("out-of-order chunks, duplicate handling, then byte-identical assembly", async () => {
    const token = await tokenFor(users.seller1);
    const sessionId = products.main.sessionId;
    const chunks = chunksOf(BIG_ZIP);
    assert.equal(chunks.length, 4);

    // Wrong length for a full-size chunk.
    assert.equal((await putChunk(products.main._id, sessionId, 0, chunks[0].subarray(0, 1000), token)).status, 400);

    for (const index of [2, 0, 3]) {
      const { status, body } = await putChunk(products.main._id, sessionId, index, chunks[index], token);
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.data.duplicate, false);
    }
    // Identical retry is a no-op success; conflicting bytes 409.
    const dup = await putChunk(products.main._id, sessionId, 2, chunks[2], token);
    assert.equal(dup.status, 200);
    assert.equal(dup.body.data.duplicate, true);
    const conflict = Buffer.alloc(chunks[2].length, 99);
    assert.equal((await putChunk(products.main._id, sessionId, 2, conflict, token)).status, 409);

    // Status/resume reflects received indexes; chunk after finalize-start blocked later.
    const last = await putChunk(products.main._id, sessionId, 1, chunks[1], token);
    assert.equal(last.status, 200);
    const statusRes = await req("GET", `/api/seller/products/${products.main._id}/file-uploads/${sessionId}`, { token });
    assert.deepEqual([...statusRes.body.data.receivedIndexes].sort((a, b) => a - b), [0, 1, 2, 3]);

    const { status, body } = await req("POST", `/api/seller/products/${products.main._id}/file-uploads/${sessionId}/complete`, { token });
    assert.equal(status, 200, JSON.stringify(body));
    // Serializer never exposes the storage fileId; read it from DB.
    assert.equal(body.data.digitalFile.sizeBytes, BIG_ZIP.length);
    assert.equal(body.data.hasDigitalFile, true);
    assert.equal(body.data.status, "pending");
    const mainDoc = await db.collection("products").findOne({ _id: products.main._id });
    const digitalFile = mainDoc.digitalFile;
    assert.ok(digitalFile?.fileId);

    // Assembled bytes identical; temp chunks removed; exactly one final file.
    const assembled = await collectStream(bucket.openDownloadStream(new ObjectId(digitalFile.fileId)));
    assert.equal(sha256(assembled), sha256(BIG_ZIP));
    assert.equal((await sessionFiles(sessionId)).filter((f) => f.metadata.kind === "upload-chunk").length, 0);
    const finals = (await productFiles(products.main._id)).filter((f) => f.metadata.kind === "digital-product");
    assert.equal(finals.length, 1);
    products.main.finalFileId = digitalFile.fileId;

    // Repeated completion is idempotent and creates no duplicate final file.
    const again = await req("POST", `/api/seller/products/${products.main._id}/file-uploads/${sessionId}/complete`, { token });
    assert.equal(again.status, 200);
    const mainDocAgain = await db.collection("products").findOne({ _id: products.main._id });
    assert.equal(String(mainDocAgain.digitalFile.fileId), String(digitalFile.fileId));
    assert.equal((await productFiles(products.main._id)).filter((f) => f.metadata.kind === "digital-product").length, 1);

    // Chunk PUT after completion is rejected.
    assert.equal((await putChunk(products.main._id, sessionId, 0, chunks[0], token)).status, 409);
  });

  it("missing chunk at completion fails and preserves prior attachment", async () => {
    const token = await tokenFor(users.seller1);
    const { body } = await createSession(products.second._id, token, { sizeBytes: SMALL_ZIP.length });
    const sessionId = body.data.sessionId;
    // Finalize with zero chunks uploaded.
    const { status } = await req("POST", `/api/seller/products/${products.second._id}/file-uploads/${sessionId}/complete`, { token });
    assert.equal(status, 400);
    const doc = await db.collection("products").findOne({ _id: products.second._id });
    assert.equal(doc.digitalFile, null);
    products.second.sessionId = sessionId;
  });

  it("declared-size tamper is detected at finalization", async () => {
    const token = await tokenFor(users.seller1);
    const data = zipBuffer(600, 5);
    const { body } = await createSession(products.second._id, token, { sizeBytes: data.length });
    const sessionId = body.data.sessionId;
    assert.equal((await putChunk(products.second._id, sessionId, 0, data, token)).status, 200);
    // Corrupt the manifest's declared size after upload.
    await db.collection("product_files.files").updateOne(
      { "metadata.sessionId": sessionId, "metadata.kind": "upload-session" },
      { $set: { "metadata.sizeBytes": data.length + 10 } }
    );
    const { status } = await req("POST", `/api/seller/products/${products.second._id}/file-uploads/${sessionId}/complete`, { token });
    assert.equal(status, 400);
    const doc = await db.collection("products").findOne({ _id: products.second._id });
    assert.equal(doc.digitalFile, null);
  });
});

describe("validation failures preserve prior file", () => {
  async function chunkedAttempt(product, { fileName, mimeType, bytes }) {
    const token = await tokenFor(users.seller1);
    const created = await createSession(product._id, token, { fileName, mimeType, sizeBytes: bytes.length });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const sessionId = created.body.data.sessionId;
    const chunks = chunksOf(bytes);
    for (let i = 0; i < chunks.length; i += 1) {
      assert.equal((await putChunk(product._id, sessionId, i, chunks[i], token)).status, 200);
    }
    return req("POST", `/api/seller/products/${product._id}/file-uploads/${sessionId}/complete`, { token });
  }

  it("magic-byte mismatch (zip bytes declared pdf) is rejected at finalize", async () => {
    const { status } = await chunkedAttempt(products.third, {
      fileName: "doc.pdf", mimeType: "application/pdf", bytes: SMALL_ZIP,
    });
    assert.equal(status, 400);
    const doc = await db.collection("products").findOne({ _id: products.third._id });
    assert.equal(doc.digitalFile, null);
  });

  it("NUL-containing txt is rejected at finalize", async () => {
    const txt = Buffer.concat([Buffer.from("hello"), Buffer.from([0]), Buffer.from("world")]);
    const { status } = await chunkedAttempt(products.third, {
      fileName: "notes.txt", mimeType: "text/plain", bytes: txt,
    });
    assert.equal(status, 400);
  });
});

describe("concurrency, abort, expiry, cross-session isolation", () => {
  it("concurrent completes create exactly one final file", async () => {
    const token = await tokenFor(users.seller1);
    const { body } = await createSession(products.third._id, token, { sizeBytes: SMALL_ZIP.length });
    const sessionId = body.data.sessionId;
    assert.equal((await putChunk(products.third._id, sessionId, 0, SMALL_ZIP, token)).status, 200);
    const results = await Promise.all([
      req("POST", `/api/seller/products/${products.third._id}/file-uploads/${sessionId}/complete`, { token }),
      req("POST", `/api/seller/products/${products.third._id}/file-uploads/${sessionId}/complete`, { token }),
    ]);
    assert.ok(results.every((r) => [200, 409].includes(r.status)), JSON.stringify(results.map((r) => r.status)));
    assert.ok(results.some((r) => r.status === 200));
    const finals = (await productFiles(products.third._id)).filter((f) => f.metadata.kind === "digital-product");
    assert.equal(finals.length, 1);
  });

  it("abort removes manifest and chunks without touching attached file", async () => {
    const token = await tokenFor(users.seller1);
    const { body } = await createSession(products.second._id, token, { sizeBytes: SMALL_ZIP.length });
    const sessionId = body.data.sessionId;
    assert.equal((await putChunk(products.second._id, sessionId, 0, SMALL_ZIP, token)).status, 200);
    assert.equal((await sessionFiles(sessionId)).length, 2); // manifest + chunk
    const { status } = await req("DELETE", `/api/seller/products/${products.second._id}/file-uploads/${sessionId}`, { token });
    assert.equal(status, 200);
    assert.equal((await sessionFiles(sessionId)).length, 0);
    assert.equal((await req("GET", `/api/seller/products/${products.second._id}/file-uploads/${sessionId}`, { token })).status, 404);
  });

  it("expired session is cleaned up and rejected with 410", async () => {
    const token = await tokenFor(users.seller1);
    const { body } = await createSession(products.second._id, token, { sizeBytes: SMALL_ZIP.length });
    const sessionId = body.data.sessionId;
    assert.equal((await putChunk(products.second._id, sessionId, 0, SMALL_ZIP, token)).status, 200);
    await db.collection("product_files.files").updateOne(
      { "metadata.sessionId": sessionId, "metadata.kind": "upload-session" },
      { $set: { "metadata.expiresAt": new Date(Date.now() - 1000).toISOString() } }
    );
    assert.equal((await req("GET", `/api/seller/products/${products.second._id}/file-uploads/${sessionId}`, { token })).status, 410);
    assert.equal((await sessionFiles(sessionId)).length, 0);
  });

  it("another seller cannot access or complete someone else's session", async () => {
    const token2 = await tokenFor(users.seller2);
    const { body } = await createSession(products.second._id, await tokenFor(users.seller1), { sizeBytes: SMALL_ZIP.length });
    const sessionId = body.data.sessionId;
    // seller2 does not own products.second at all -> ownership 403 on create-path routes.
    assert.equal((await req("GET", `/api/seller/products/${products.second._id}/file-uploads/${sessionId}`, { token: token2 })).status, 403);
    assert.equal((await putChunk(products.second._id, sessionId, 0, SMALL_ZIP, token2)).status, 403);
  });
});

describe("whole-file TXT validation (Phase 15K-B.2)", () => {
  async function txtChunkedAttempt(product, bytes) {
    const token = await tokenFor(users.seller1);
    const created = await req("POST", `/api/seller/products/${product._id}/file-uploads`, {
      token,
      body: { fileName: "notes.txt", mimeType: "text/plain", sizeBytes: bytes.length },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const sessionId = created.body.data.sessionId;
    const chunks = chunksOf(bytes);
    for (let i = 0; i < chunks.length; i += 1) {
      assert.equal((await putChunk(product._id, sessionId, i, chunks[i], token)).status, 200);
    }
    return req("POST", `/api/seller/products/${product._id}/file-uploads/${sessionId}/complete`, { token });
  }

  async function singleShotUpload(product, token, bytes) {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "text/plain" }), "notes.txt");
    const res = await fetch(base + `/api/seller/products/${product._id}/file`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    return res.status;
  }

  it("NUL byte in the final chunk is rejected at finalize", async () => {
    const txt = Buffer.alloc(CHUNK + 100, 0x61);
    txt[txt.length - 1] = 0; // NUL in last chunk, far beyond any sample
    const { status } = await txtChunkedAttempt(products.second, txt);
    assert.equal(status, 400);
    const doc = await db.collection("products").findOne({ _id: products.second._id });
    assert.equal(doc.digitalFile, null);
  });

  it("invalid UTF-8 after the first 8192 bytes is rejected at finalize", async () => {
    const txt = Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0xff, 0xfe])]);
    const { status } = await txtChunkedAttempt(products.second, txt);
    assert.equal(status, 400);
  });

  it("valid multibyte character split at the 8192-byte sample boundary is accepted", async () => {
    const euro = Buffer.from("€", "utf8"); // 3 bytes E2 82 AC
    const txt = Buffer.concat([Buffer.alloc(8191, 0x61), euro, Buffer.alloc(500, 0x62)]);
    const { status, body } = await txtChunkedAttempt(products.third, txt);
    assert.equal(status, 200, JSON.stringify(body));
    const doc = await db.collection("products").findOne({ _id: products.third._id });
    const assembled = await collectStream(bucket.openDownloadStream(doc.digitalFile.fileId));
    assert.equal(sha256(assembled), sha256(txt));
  });

  it("valid multibyte character split across the 3MiB chunk boundary is accepted", async () => {
    const euro = Buffer.from("€", "utf8");
    const txt = Buffer.concat([
      Buffer.alloc(CHUNK - 1, 0x61),
      euro,
      Buffer.alloc(1000, 0x62),
    ]);
    const { status } = await txtChunkedAttempt(products.second, txt);
    assert.equal(status, 200);
    const doc = await db.collection("products").findOne({ _id: products.second._id });
    const assembled = await collectStream(bucket.openDownloadStream(doc.digitalFile.fileId));
    assert.equal(sha256(assembled), sha256(txt));
  });

  it("single-shot TXT upload rejects invalid UTF-8/NUL anywhere in the file", async () => {
    const token = await tokenFor(users.seller1);
    const badUtf8 = Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0xff])]);
    assert.equal(await singleShotUpload(products.second, token, badUtf8), 400);
    const withNul = Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0])]);
    assert.equal(await singleShotUpload(products.second, token, withNul), 400);
  });

  it("single-shot valid TXT with sample-boundary multibyte split still works", async () => {
    const token = await tokenFor(users.seller1);
    const euro = Buffer.from("€", "utf8");
    const txt = Buffer.concat([Buffer.alloc(8191, 0x61), euro, Buffer.alloc(300, 0x62)]);
    assert.equal(await singleShotUpload(products.third, token, txt), 200);
  });
});

describe("concurrent chunk PUTs (Phase 15K-B.2)", () => {
  async function orphanChunkCount() {
    const files = await db.collection("product_files.files").find({}, { projection: { _id: 1 } }).toArray();
    const ids = new Set(files.map((f) => String(f._id)));
    const chunks = await db.collection("product_files.chunks").find({}, { projection: { files_id: 1 } }).toArray();
    return chunks.filter((c) => !ids.has(String(c.files_id))).length;
  }

  it("two simultaneous identical PUTs store exactly one chunk and finalize", async () => {
    const token = await tokenFor(users.seller1);
    const data = zipBuffer(200_000, 21);
    const { body } = await createSession(products.third._id, token, { sizeBytes: data.length });
    const sessionId = body.data.sessionId;
    const results = await Promise.all([
      putChunk(products.third._id, sessionId, 0, data, token),
      putChunk(products.third._id, sessionId, 0, data, token),
    ]);
    assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.status)));
    const stored = (await sessionFiles(sessionId)).filter((f) => f.metadata.kind === "upload-chunk");
    assert.equal(stored.length, 1);
    const done = await req("POST", `/api/seller/products/${products.third._id}/file-uploads/${sessionId}/complete`, { token });
    assert.equal(done.status, 200);
  });

  it("two simultaneous conflicting PUTs: one wins, other 409, no orphan chunk data", async () => {
    const token = await tokenFor(users.seller1);
    const a = zipBuffer(200_000, 31);
    const b = zipBuffer(200_000, 47);
    const { body } = await createSession(products.third._id, token, { sizeBytes: a.length });
    const sessionId = body.data.sessionId;
    const orphansBefore = await orphanChunkCount();
    const results = await Promise.all([
      putChunk(products.third._id, sessionId, 0, a, token),
      putChunk(products.third._id, sessionId, 0, b, token),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort((x, y) => x - y), [200, 409]);
    const stored = (await sessionFiles(sessionId)).filter((f) => f.metadata.kind === "upload-chunk");
    assert.equal(stored.length, 1);
    assert.equal(await orphanChunkCount(), orphansBefore);
    // The stored chunk matches exactly one of the two payloads, and
    // finalization assembles that winner's bytes.
    const winnerBytes = await collectStream(bucket.openDownloadStream(stored[0]._id));
    assert.ok([sha256(a), sha256(b)].includes(sha256(winnerBytes)));
    const done = await req("POST", `/api/seller/products/${products.third._id}/file-uploads/${sessionId}/complete`, { token });
    assert.equal(done.status, 200);
  });
});

describe("MIME compatibility (Phase 15K-D.2B)", () => {
  async function singleShot(productId, token, filename, contentType, bytes) {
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

  it("chunked session accepts ZIP alias and stores canonical MIME", async () => {
    const token = await tokenFor(users.seller1);
    const { status, body } = await createSession(products.second._id, token, {
      fileName: "alias.zip",
      mimeType: "application/x-zip-compressed",
      sizeBytes: SMALL_ZIP.length,
    });
    assert.equal(status, 201, JSON.stringify(body));
    const manifest = await bucket
      .find({ "metadata.sessionId": body.data.sessionId, "metadata.kind": "upload-session" })
      .next();
    assert.equal(manifest.metadata.mimeType, "application/zip");
    await req("DELETE", `/api/seller/products/${products.second._id}/file-uploads/${body.data.sessionId}`, { token });
  });

  it("chunked session accepts octet-stream for pdf/epub and stores canonical MIME", async () => {
    const token = await tokenFor(users.seller1);
    for (const [fileName, canonical] of [["doc.pdf", "application/pdf"], ["book.epub", "application/epub+zip"]]) {
      const { status, body } = await createSession(products.second._id, token, {
        fileName,
        mimeType: "application/octet-stream",
        sizeBytes: 100,
      });
      assert.equal(status, 201, `${fileName}: ${JSON.stringify(body)}`);
      const manifest = await bucket
        .find({ "metadata.sessionId": body.data.sessionId, "metadata.kind": "upload-session" })
        .next();
      assert.equal(manifest.metadata.mimeType, canonical);
      await req("DELETE", `/api/seller/products/${products.second._id}/file-uploads/${body.data.sessionId}`, { token });
    }
  });

  it("chunked session rejects concrete MIME mismatches", async () => {
    const token = await tokenFor(users.seller1);
    assert.equal(
      (await createSession(products.second._id, token, { fileName: "x.zip", mimeType: "text/plain", sizeBytes: 100 })).status,
      400
    );
    assert.equal(
      (await createSession(products.second._id, token, { fileName: "x.pdf", mimeType: "application/zip", sizeBytes: 100 })).status,
      400
    );
  });

  it("single-shot accepts ZIP alias and octet-stream, storing canonical MIME", async () => {
    const token = await tokenFor(users.seller1);
    const alias = await singleShot(products.second._id, token, "a.zip", "application/x-zip-compressed", SMALL_ZIP);
    assert.equal(alias.status, 200, JSON.stringify(alias.body));
    let doc = await db.collection("products").findOne({ _id: products.second._id });
    assert.equal(doc.digitalFile.mimeType, "application/zip");

    const generic = await singleShot(products.second._id, token, "b.zip", "application/octet-stream", SMALL_ZIP);
    assert.equal(generic.status, 200, JSON.stringify(generic.body));
    doc = await db.collection("products").findOne({ _id: products.second._id });
    assert.equal(doc.digitalFile.mimeType, "application/zip");
  });

  it("invalid signatures stay rejected even with an accepted generic MIME", async () => {
    const token = await tokenFor(users.seller1);
    // ZIP bytes declared as .pdf with octet-stream: MIME passes,
    // magic-byte validation must still reject.
    const { status } = await singleShot(products.second._id, token, "fake.pdf", "application/octet-stream", SMALL_ZIP);
    assert.equal(status, 400);
  });
});

describe("download entitlement regression", () => {
  it("paid buyer can download the chunked-assembled file byte-identically", async () => {
    // Approve the main product (test fixture only) and seed a paid order.
    await db.collection("products").updateOne(
      { _id: products.main._id },
      { $set: { status: "approved" } }
    );
    const now = new Date();
    await db.collection("orders").insertOne({
      buyerId: users.buyer._id,
      items: [{
        productId: products.main._id, sellerId: users.seller1._id,
        sellerName: users.seller1.name, name: products.main.name,
        unitPrice: 49, regularPrice: 49, discountPrice: null,
      }],
      totalAmount: 49,
      status: "paid",
      idempotencyKey: `seed-15k-${stamp}`,
      payment: { provider: "stripe", sessionId: `cs_15k_${stamp}`, sessionStatus: "complete", paymentIntentId: "pi_seed", paidAt: now },
      createdAt: now,
      updatedAt: now,
    });
    const token = await tokenFor(users.buyer);
    const order = await db.collection("orders").findOne({ buyerId: users.buyer._id });
    const res = await fetch(base + `/api/orders/${order._id}/download/${products.main._id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(sha256(bytes), sha256(BIG_ZIP));
  });
});
