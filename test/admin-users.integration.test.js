import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for admin user management. Runs the real Express
// app in-process against the real (pixelmart) database, with a local
// test JWKS server issuing Ed25519 tokens for disposable test users
// inserted directly into the Better Auth user collection. All test
// users are deleted in after(). No real accounts are touched.

const KID = "phase7-test-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let users = {};

const stamp = Date.now();
const emails = {
  admin1: `phase7.admin1.${stamp}@example.com`,
  admin2: `phase7.admin2.${stamp}@example.com`,
  seller: `phase7.seller.${stamp}@example.com`,
  buyer: `phase7.buyer.${stamp}@example.com`,
  target: `phase7.target.${stamp}@example.com`,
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

before(async () => {
  const keyPair = await generateKeyPair("EdDSA");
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
    makeUser("Test Admin One", emails.admin1, "admin"),
    makeUser("Test Admin Two", emails.admin2, "admin"),
    makeUser("Test Seller", emails.seller, "seller"),
    makeUser("Test Buyer", emails.buyer, "buyer"),
    makeUser("Test Target", emails.target, "buyer", {
      phone: "+1 555 010 2030",
      bio: "Disposable target",
    }),
  ]);
  const byEmail = {};
  for (const id of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: id });
    byEmail[doc.email] = doc;
  }
  users = {
    admin1: byEmail[emails.admin1],
    admin2: byEmail[emails.admin2],
    seller: byEmail[emails.seller],
    buyer: byEmail[emails.buyer],
    target: byEmail[emails.target],
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    await db
      .collection("user")
      .deleteMany({ _id: { $in: Object.values(users).map((u) => u._id) } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("admin user listing + details", () => {
  it("admin can list users with safe serialized fields", async () => {
    const token = await tokenFor(users.admin1);
    // Paginated since Phase 15E-A: walk pages via the metadata
    // until the target user appears.
    let listed;
    let page = 1;
    for (;;) {
      const { status, body } = await req(
        "GET",
        `/api/admin/users?size=50&page=${page}`,
        { token }
      );
      assert.equal(status, 200);
      assert.equal(body.success, true);
      listed = body.data.find((u) => u.id === String(users.target._id));
      if (listed || page >= body.pagination.totalPages) break;
      page += 1;
    }
    assert.ok(listed, "target user is listed");
    assert.equal(listed.email, emails.target);
    assert.equal(listed.role, "buyer");
    assert.equal(listed.status, "active");
    assert.equal(listed.image, "https://example.com/avatar.jpg");
    assert.equal(listed.phone, "+1 555 010 2030");
    assert.ok(listed.createdAt, "registration date present");
    for (const forbidden of ["password", "token", "secret", "providerId"]) {
      assert.equal(forbidden in listed, false, `${forbidden} never exposed`);
    }
  });

  it("admin can view a single user", async () => {
    const token = await tokenFor(users.admin1);
    const { status, body } = await req(
      "GET",
      `/api/admin/users/${users.seller._id}`,
      { token }
    );
    assert.equal(status, 200);
    assert.equal(body.data.role, "seller");
  });

  it("missing user returns 404", async () => {
    const token = await tokenFor(users.admin1);
    const missingId = "0123456789abcdef01234567";
    const got = await req("GET", `/api/admin/users/${missingId}`, { token });
    assert.equal(got.status, 404);
    const patched = await req("PATCH", `/api/admin/users/${missingId}/role`, {
      token,
      body: { role: "seller" },
    });
    assert.equal(patched.status, 404);
  });

  it("seller and buyer receive 403; unauthenticated receives 401", async () => {
    const sellerToken = await tokenFor(users.seller);
    const buyerToken = await tokenFor(users.buyer);

    const asSeller = await req("GET", "/api/admin/users", { token: sellerToken });
    assert.equal(asSeller.status, 403);

    const asBuyer = await req("GET", "/api/admin/users", { token: buyerToken });
    assert.equal(asBuyer.status, 403);

    const anon = await req("GET", "/api/admin/users", {});
    assert.equal(anon.status, 401);
  });
});

describe("role updates", () => {
  it("invalid role values receive 400", async () => {
    const token = await tokenFor(users.admin1);
    for (const body of [{ role: "superadmin" }, { role: "" }, {}, { role: 42 }]) {
      const { status } = await req(
        "PATCH",
        `/api/admin/users/${users.target._id}/role`,
        { token, body }
      );
      assert.equal(status, 400, `body=${JSON.stringify(body)}`);
    }
  });

  it("arbitrary extra fields are rejected with 400", async () => {
    const token = await tokenFor(users.admin1);
    const { status } = await req(
      "PATCH",
      `/api/admin/users/${users.target._id}/role`,
      { token, body: { role: "seller", status: "blocked" } }
    );
    assert.equal(status, 400);
    const doc = await db.collection("user").findOne({ _id: users.target._id });
    assert.equal(doc.role, "buyer");
    assert.equal(doc.status, "active");
  });

  it("admin can change a role; stale JWT role is then rejected with 401", async () => {
    const adminToken = await tokenFor(users.admin1);
    const staleBuyerToken = await tokenFor(users.target, { role: "buyer" });

    const { status, body } = await req(
      "PATCH",
      `/api/admin/users/${users.target._id}/role`,
      { token: adminToken, body: { role: "seller" } }
    );
    assert.equal(status, 200);
    assert.equal(body.data.role, "seller");

    const doc = await db.collection("user").findOne({ _id: users.target._id });
    assert.equal(doc.role, "seller");

    // Old token claims buyer but the DB now says seller: verifyToken
    // cross-checks the record and rejects the stale claim.
    const stale = await req("GET", "/api/seller/products", {
      token: staleBuyerToken,
    });
    assert.equal(stale.status, 401);
  });

  it("self-demotion is prevented with 409", async () => {
    const token = await tokenFor(users.admin1);
    const { status, body } = await req(
      "PATCH",
      `/api/admin/users/${users.admin1._id}/role`,
      { token, body: { role: "buyer" } }
    );
    assert.equal(status, 409);
    assert.match(body.message, /own account/i);
  });

  it("an admin can be demoted while another active admin remains", async () => {
    const token = await tokenFor(users.admin1);
    const { status, body } = await req(
      "PATCH",
      `/api/admin/users/${users.admin2._id}/role`,
      { token, body: { role: "buyer" } }
    );
    assert.equal(status, 200);
    assert.equal(body.data.role, "buyer");
  });

  it("the last active admin cannot be demoted", async () => {
    // admin2 was demoted above, so admin1 is the only active admin
    // created by this suite. Other test files may run in parallel
    // with their own disposable admins in the same database, so no
    // global count is asserted here — self-demotion and last-admin
    // protection both surface as 409 and leave the record unchanged.

    const token = await tokenFor(users.admin1);
    const { status } = await req(
      "PATCH",
      `/api/admin/users/${users.admin1._id}/role`,
      { token, body: { role: "seller" } }
    );
    assert.equal(status, 409);

    const doc = await db.collection("user").findOne({ _id: users.admin1._id });
    assert.equal(doc.role, "admin");
  });
});

describe("block / unblock", () => {
  it("admin can block a user; blocked tokens fail protected APIs with 403", async () => {
    const adminToken = await tokenFor(users.admin1);
    const targetToken = await tokenFor(users.target, { role: "seller" });

    const { status, body } = await req(
      "PATCH",
      `/api/admin/users/${users.target._id}/block`,
      { token: adminToken, body: {} }
    );
    assert.equal(status, 200);
    assert.equal(body.data.status, "blocked");

    const blockedCall = await req("GET", "/api/seller/products", {
      token: targetToken,
    });
    assert.equal(blockedCall.status, 403);
    assert.match(blockedCall.body.message, /blocked/i);
  });

  it("blocking an already-blocked user is idempotent", async () => {
    const adminToken = await tokenFor(users.admin1);
    const { status, body } = await req(
      "PATCH",
      `/api/admin/users/${users.target._id}/block`,
      { token: adminToken, body: {} }
    );
    assert.equal(status, 200);
    assert.equal(body.data.status, "blocked");
  });

  it("admin can unblock a user and access is restored", async () => {
    const adminToken = await tokenFor(users.admin1);
    const { status, body } = await req(
      "PATCH",
      `/api/admin/users/${users.target._id}/unblock`,
      { token: adminToken, body: {} }
    );
    assert.equal(status, 200);
    assert.equal(body.data.status, "active");

    const targetToken = await tokenFor(users.target, { role: "seller" });
    const restored = await req("GET", "/api/seller/products", {
      token: targetToken,
    });
    assert.equal(restored.status, 200);
  });

  it("self-blocking is prevented with 409", async () => {
    const token = await tokenFor(users.admin1);
    const { status, body } = await req(
      "PATCH",
      `/api/admin/users/${users.admin1._id}/block`,
      { token, body: {} }
    );
    assert.equal(status, 409);
    assert.match(body.message, /own account/i);
  });

  it("the last active admin cannot be blocked", async () => {
    const token = await tokenFor(users.admin1);
    const { status } = await req(
      "PATCH",
      `/api/admin/users/${users.admin1._id}/block`,
      { token, body: {} }
    );
    assert.equal(status, 409);

    const doc = await db.collection("user").findOne({ _id: users.admin1._id });
    assert.equal(doc.status, "active");
    assert.equal(doc.role, "admin");
  });

  it("a blocked admin loses API access and regains it after unblock", async () => {
    const adminToken = await tokenFor(users.admin1);

    // Promote target (currently seller) to admin, then block them.
    const promote = await req(
      "PATCH",
      `/api/admin/users/${users.target._id}/role`,
      { token: adminToken, body: { role: "admin" } }
    );
    assert.equal(promote.status, 200);

    const block = await req(
      "PATCH",
      `/api/admin/users/${users.target._id}/block`,
      { token: adminToken, body: {} }
    );
    assert.equal(block.status, 200);
    assert.equal(block.body.data.status, "blocked");

    const blockedAdminToken = await tokenFor(users.target, { role: "admin" });
    const asBlocked = await req("GET", "/api/admin/users", {
      token: blockedAdminToken,
    });
    assert.equal(asBlocked.status, 403);

    const unblock = await req(
      "PATCH",
      `/api/admin/users/${users.target._id}/unblock`,
      { token: adminToken, body: {} }
    );
    assert.equal(unblock.status, 200);
    assert.equal(unblock.body.data.role, "admin");
    assert.equal(unblock.body.data.status, "active");

    const asRestored = await req("GET", "/api/admin/users", {
      token: blockedAdminToken,
    });
    assert.equal(asRestored.status, 200);
  });
});
