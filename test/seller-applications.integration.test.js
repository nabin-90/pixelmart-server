import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for seller applications. Runs the real Express
// app in-process against the real (pixelmart) database, with a local
// test JWKS server issuing Ed25519 tokens for disposable test users
// inserted directly into the Better Auth user collection. All test
// users and applications are deleted in after(). No real accounts
// are touched, and the admin role-management API is exercised only
// through direct DB edits where a test needs a pre-promoted user.

const KID = "phase10-test-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let users = {};

const stamp = Date.now();
const emails = {
  admin: `phase10.admin.${stamp}@example.com`,
  buyer1: `phase10.buyer1.${stamp}@example.com`,
  buyer2: `phase10.buyer2.${stamp}@example.com`,
  buyer3: `phase10.buyer3.${stamp}@example.com`,
  buyer4: `phase10.buyer4.${stamp}@example.com`,
  seller: `phase10.seller.${stamp}@example.com`,
  blockedBuyer: `phase10.blocked.${stamp}@example.com`,
};

let buyer1AppId;
let buyer2AppId;
let buyer2SecondAppId;
let buyer4AppId;

const validStoreFields = {
  storeName: "Pixel UI Kits",
  storeDescription: "Handmade UI kits and website templates.",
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

async function userDoc(user) {
  return db.collection("user").findOne({ _id: user._id });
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
    phone: "+1 555 010 2030",
    role,
    status: "active",
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase10 Admin", emails.admin, "admin"),
    makeUser("Phase10 Buyer One", emails.buyer1, "buyer"),
    makeUser("Phase10 Buyer Two", emails.buyer2, "buyer"),
    makeUser("Phase10 Buyer Three", emails.buyer3, "buyer"),
    makeUser("Phase10 Buyer Four", emails.buyer4, "buyer"),
    makeUser("Phase10 Seller", emails.seller, "seller"),
    makeUser("Phase10 Blocked Buyer", emails.blockedBuyer, "buyer", {
      status: "blocked",
    }),
  ]);
  const byEmail = {};
  for (const id of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: id });
    byEmail[doc.email] = doc;
  }
  users = {
    admin: byEmail[emails.admin],
    buyer1: byEmail[emails.buyer1],
    buyer2: byEmail[emails.buyer2],
    buyer3: byEmail[emails.buyer3],
    buyer4: byEmail[emails.buyer4],
    seller: byEmail[emails.seller],
    blockedBuyer: byEmail[emails.blockedBuyer],
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    const applicantIds = Object.values(users).map((u) => u._id);
    await db
      .collection("seller_applications")
      .deleteMany({ applicantId: { $in: applicantIds } });
    await db
      .collection("user")
      .deleteMany({ _id: { $in: applicantIds } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("buyer submission", () => {
  it("buyer can submit; note is trimmed; response is pending", async () => {
    const token = await tokenFor(users.buyer1);
    const { status, body } = await req("POST", "/api/seller-applications", {
      token,
      body: {
        storeName: "  Pixel UI Kits  ",
        storeDescription: "  Handmade UI kits and website templates.  ",
        applicationNote: "  I make UI kits.  ",
      },
    });
    assert.equal(status, 201);
    assert.equal(body.data.status, "pending");
    assert.equal(body.data.storeName, "Pixel UI Kits");
    assert.equal(
      body.data.storeDescription,
      "Handmade UI kits and website templates."
    );
    assert.equal(body.data.applicationNote, "I make UI kits.");
    assert.equal(body.data.applicantId, String(users.buyer1._id));
    assert.equal(body.data.rejectionReason, null);
    assert.equal(body.data.reviewedBy, null);
    assert.ok(body.data.createdAt);
    buyer1AppId = body.data.id;
  });

  it("duplicate pending submission returns 409", async () => {
    const token = await tokenFor(users.buyer1);
    const { status } = await req("POST", "/api/seller-applications", {
      token,
      body: { ...validStoreFields },
    });
    assert.equal(status, 409);
  });

  it("concurrent duplicate submissions produce exactly one 201 and one 409", async () => {
    const token = await tokenFor(users.buyer2);
    const results = await Promise.all([
      req("POST", "/api/seller-applications", {
        token,
        body: { ...validStoreFields },
      }),
      req("POST", "/api/seller-applications", {
        token,
        body: { ...validStoreFields },
      }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 409]);
    buyer2AppId = results.find((r) => r.status === 201).body.data.id;
  });

  it("extra/untrusted fields and invalid notes return 400", async () => {
    const token = await tokenFor(users.buyer2);
    for (const body of [
      { ...validStoreFields, role: "seller" },
      { ...validStoreFields, status: "approved" },
      { ...validStoreFields, applicantId: String(users.admin._id) },
      { ...validStoreFields, applicationNote: 42 },
      { ...validStoreFields, applicationNote: "x".repeat(501) },
    ]) {
      const { status } = await req("POST", "/api/seller-applications", {
        token,
        body,
      });
      assert.equal(status, 400, JSON.stringify(body).slice(0, 60));
    }
  });

  it("missing or invalid store fields return 400", async () => {
    const token = await tokenFor(users.buyer2);
    for (const body of [
      {},
      { applicationNote: "note only" },
      { storeName: "Only Name" },
      { storeDescription: "Only description" },
      { storeName: "   ", storeDescription: "Description" },
      { storeName: "Shop", storeDescription: "   " },
      { storeName: "x".repeat(121), storeDescription: "Description" },
      { storeName: "Shop", storeDescription: "x".repeat(501) },
      { storeName: 42, storeDescription: "Description" },
      { storeName: "Shop", storeDescription: 42 },
    ]) {
      const { status } = await req("POST", "/api/seller-applications", {
        token,
        body,
      });
      assert.equal(status, 400, JSON.stringify(body).slice(0, 70));
    }
  });

  it("sellers and admins cannot submit (403); anonymous gets 401", async () => {
    const sellerToken = await tokenFor(users.seller);
    const adminToken = await tokenFor(users.admin);
    assert.equal(
      (await req("POST", "/api/seller-applications", { token: sellerToken, body: {} })).status,
      403
    );
    assert.equal(
      (await req("POST", "/api/seller-applications", { token: adminToken, body: {} })).status,
      403
    );
    assert.equal(
      (await req("POST", "/api/seller-applications", { body: {} })).status,
      401
    );
  });

  it("blocked buyers cannot submit (403)", async () => {
    const token = await tokenFor(users.blockedBuyer);
    const { status, body } = await req("POST", "/api/seller-applications", {
      token,
      body: { ...validStoreFields },
    });
    assert.equal(status, 403);
    assert.match(body.message, /blocked/i);
  });

  it("GET /me returns the own latest application, or null when none", async () => {
    const token1 = await tokenFor(users.buyer1);
    const mine = await req("GET", "/api/seller-applications/me", { token: token1 });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.data.id, buyer1AppId);
    assert.equal(mine.body.data.status, "pending");

    const token3 = await tokenFor(users.buyer3);
    const none = await req("GET", "/api/seller-applications/me", { token: token3 });
    assert.equal(none.status, 200);
    assert.equal(none.body.data, null);
  });

  it("GET /me allows any authenticated user; unrelated users get null", async () => {
    // A seller who never applied retrieves their own (empty) record,
    // never anyone else's.
    const token = await tokenFor(users.seller);
    const { status, body } = await req("GET", "/api/seller-applications/me", {
      token,
    });
    assert.equal(status, 200);
    assert.equal(body.data, null);
  });

  it("GET /me rejects anonymous (401) and blocked (403) users", async () => {
    const anon = await req("GET", "/api/seller-applications/me", {});
    assert.equal(anon.status, 401);

    const blockedToken = await tokenFor(users.blockedBuyer);
    const blocked = await req("GET", "/api/seller-applications/me", {
      token: blockedToken,
    });
    assert.equal(blocked.status, 403);
    assert.match(blocked.body.message, /blocked/i);
  });
});

describe("admin list and detail", () => {
  it("admin can list pending applications; invalid status filter 400", async () => {
    const token = await tokenFor(users.admin);
    const { status, body } = await req(
      "GET",
      "/api/admin/seller-applications?status=pending",
      { token }
    );
    assert.equal(status, 200);
    const ids = body.data.map((a) => a.id);
    assert.ok(ids.includes(buyer1AppId));
    assert.ok(ids.includes(buyer2AppId));

    const bad = await req("GET", "/api/admin/seller-applications?status=nope", {
      token,
    });
    assert.equal(bad.status, 400);
  });

  it("buyer and seller tokens cannot access admin application routes (403)", async () => {
    const buyerToken = await tokenFor(users.buyer1);
    const sellerToken = await tokenFor(users.seller);
    assert.equal(
      (await req("GET", "/api/admin/seller-applications", { token: buyerToken })).status,
      403
    );
    assert.equal(
      (await req("GET", `/api/admin/seller-applications/${buyer1AppId}`, { token: sellerToken })).status,
      403
    );
  });

  it("admin detail includes allowlisted applicant fields only", async () => {
    const token = await tokenFor(users.admin);
    const { status, body } = await req(
      "GET",
      `/api/admin/seller-applications/${buyer1AppId}`,
      { token }
    );
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body.data.applicant).sort(), [
      "bio",
      "email",
      "id",
      "image",
      "name",
    ]);
    assert.equal(body.data.applicant.email, emails.buyer1);
    for (const forbidden of ["phone", "status", "password"]) {
      assert.equal(forbidden in body.data.applicant, false);
    }
  });

  it("missing application 404; malformed id 400", async () => {
    const token = await tokenFor(users.admin);
    const missing = await req(
      "GET",
      "/api/admin/seller-applications/0123456789abcdef01234567",
      { token }
    );
    assert.equal(missing.status, 404);
    const malformed = await req("GET", "/api/admin/seller-applications/abc", {
      token,
    });
    assert.equal(malformed.status, 400);
  });
});

describe("rejection and reapplication", () => {
  it("reject requires a valid trimmed reason (400s)", async () => {
    const token = await tokenFor(users.admin);
    for (const body of [
      {},
      { reason: "   " },
      { reason: "x".repeat(1001) },
      { reason: "ok", role: "seller" },
      { reason: 42 },
    ]) {
      const { status } = await req(
        "PATCH",
        `/api/admin/seller-applications/${buyer2AppId}/reject`,
        { token, body }
      );
      assert.equal(status, 400, JSON.stringify(body).slice(0, 60));
    }
  });

  it("buyers cannot reject applications (403)", async () => {
    const token = await tokenFor(users.buyer1);
    const { status } = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer2AppId}/reject`,
      { token, body: { reason: "self reject" } }
    );
    assert.equal(status, 403);
  });

  it("admin reject stores reason/reviewer/date and keeps role buyer", async () => {
    const token = await tokenFor(users.admin);
    const { status, body } = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer2AppId}/reject`,
      { token, body: { reason: "  Incomplete portfolio  " } }
    );
    assert.equal(status, 200);
    assert.equal(body.data.status, "rejected");
    assert.equal(body.data.rejectionReason, "Incomplete portfolio");
    assert.equal(body.data.reviewedBy, String(users.admin._id));
    assert.ok(body.data.reviewedAt);
    assert.equal((await userDoc(users.buyer2)).role, "buyer");
  });

  it("completed applications cannot be re-reviewed (409)", async () => {
    const token = await tokenFor(users.admin);
    const approve = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer2AppId}/approve`,
      { token, body: {} }
    );
    assert.equal(approve.status, 409);
    const rejectAgain = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer2AppId}/reject`,
      { token, body: { reason: "again" } }
    );
    assert.equal(rejectAgain.status, 409);
  });

  it("rejected applicant sees the reason via /me and can re-apply", async () => {
    const token = await tokenFor(users.buyer2);
    const mine = await req("GET", "/api/seller-applications/me", { token });
    assert.equal(mine.body.data.status, "rejected");
    assert.equal(mine.body.data.rejectionReason, "Incomplete portfolio");

    const again = await req("POST", "/api/seller-applications", {
      token,
      body: { ...validStoreFields, applicationNote: "Second attempt" },
    });
    assert.equal(again.status, 201);
    assert.equal(again.body.data.storeName, validStoreFields.storeName);
    assert.equal(again.body.data.status, "pending");
    assert.notEqual(again.body.data.id, buyer2AppId);
    buyer2SecondAppId = again.body.data.id;

    const latest = await req("GET", "/api/seller-applications/me", { token });
    assert.equal(latest.body.data.id, buyer2SecondAppId);
  });
});

describe("approval", () => {
  it("approve rejects extra body fields (400)", async () => {
    const token = await tokenFor(users.admin);
    const { status } = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer1AppId}/approve`,
      { token, body: { role: "admin" } }
    );
    assert.equal(status, 400);
  });

  it("approval promotes buyer to seller atomically; stale JWT gets 401", async () => {
    const adminToken = await tokenFor(users.admin);
    const staleBuyerToken = await tokenFor(users.buyer1, { role: "buyer" });

    const { status, body } = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer1AppId}/approve`,
      { token: adminToken, body: {} }
    );
    assert.equal(status, 200);
    assert.equal(body.data.status, "approved");
    assert.equal(body.data.reviewedBy, String(users.admin._id));
    assert.ok(body.data.reviewedAt);
    assert.equal((await userDoc(users.buyer1)).role, "seller");

    const stale = await req("GET", "/api/seller-applications/me", {
      token: staleBuyerToken,
    });
    assert.equal(stale.status, 401);

    const freshSellerToken = await tokenFor(users.buyer1, { role: "seller" });
    const asSeller = await req("POST", "/api/seller-applications", {
      token: freshSellerToken,
      body: {},
    });
    assert.equal(asSeller.status, 403);

    // The newly approved seller can still retrieve their own
    // approved application after signing in again with seller claims.
    const mine = await req("GET", "/api/seller-applications/me", {
      token: freshSellerToken,
    });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.data.id, buyer1AppId);
    assert.equal(mine.body.data.status, "approved");
  });

  it("approved applications cannot be re-reviewed (409)", async () => {
    const token = await tokenFor(users.admin);
    const approveAgain = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer1AppId}/approve`,
      { token, body: {} }
    );
    assert.equal(approveAgain.status, 409);
    const reject = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer1AppId}/reject`,
      { token, body: { reason: "too late" } }
    );
    assert.equal(reject.status, 409);
  });

  it("already manually promoted sellers can be approved without role change", async () => {
    // buyer2's second application is pending; promote manually first.
    await db
      .collection("user")
      .updateOne(
        { _id: users.buyer2._id },
        { $set: { role: "seller" } }
      );
    const token = await tokenFor(users.admin);
    const { status, body } = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer2SecondAppId}/approve`,
      { token, body: {} }
    );
    assert.equal(status, 200);
    assert.equal(body.data.status, "approved");
    assert.equal((await userDoc(users.buyer2)).role, "seller");
  });

  it("blocked applicants cannot be approved (409) but can be rejected", async () => {
    const buyer4Token = await tokenFor(users.buyer4);
    const submitted = await req("POST", "/api/seller-applications", {
      token: buyer4Token,
      body: { ...validStoreFields },
    });
    assert.equal(submitted.status, 201);
    buyer4AppId = submitted.body.data.id;

    await db
      .collection("user")
      .updateOne(
        { _id: users.buyer4._id },
        { $set: { status: "blocked" } }
      );

    const adminToken = await tokenFor(users.admin);
    const approve = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer4AppId}/approve`,
      { token: adminToken, body: {} }
    );
    assert.equal(approve.status, 409);

    const reject = await req(
      "PATCH",
      `/api/admin/seller-applications/${buyer4AppId}/reject`,
      { token: adminToken, body: { reason: "Blocked account" } }
    );
    assert.equal(reject.status, 200);
    const doc = await userDoc(users.buyer4);
    assert.equal(doc.role, "buyer");
    assert.equal(doc.status, "blocked");
  });
});

describe("legacy records without store fields", () => {
  it("serialize missing store fields as null for buyer and admin", async () => {
    // buyer3 has not applied in this suite until now.
    const now = new Date();
    const inserted = await db.collection("seller_applications").insertOne({
      applicantId: users.buyer3._id,
      status: "rejected",
      applicationNote: "legacy note",
      rejectionReason: "legacy reason",
      reviewedBy: null,
      reviewedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    const legacyId = String(inserted.insertedId);

    const buyerToken = await tokenFor(users.buyer3);
    const mine = await req("GET", "/api/seller-applications/me", {
      token: buyerToken,
    });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.data.id, legacyId);
    assert.equal(mine.body.data.storeName, null);
    assert.equal(mine.body.data.storeDescription, null);
    assert.equal(mine.body.data.applicationNote, "legacy note");

    const adminToken = await tokenFor(users.admin);
    const detail = await req(
      "GET",
      `/api/admin/seller-applications/${legacyId}`,
      { token: adminToken }
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.storeName, null);
    assert.equal(detail.body.data.storeDescription, null);
  });
});
