import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { verifyToken } from "../src/middleware/auth.middleware.js";
import { verifyOwnership } from "../src/middleware/ownership.middleware.js";
import {
  verifyAdmin,
  verifyBuyer,
  verifySeller,
} from "../src/middleware/role.middleware.js";

function mockRes() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

async function run(middleware, req) {
  const res = mockRes();
  let nextCalled = false;
  let nextError = null;
  await middleware(req, res, (err) => {
    nextCalled = true;
    nextError = err || null;
  });
  return { res, nextCalled, nextError };
}

describe("role middleware (exact role only)", () => {
  const guards = [
    ["admin", verifyAdmin],
    ["seller", verifySeller],
    ["buyer", verifyBuyer],
  ];

  for (const [guardRole, guard] of guards) {
    for (const role of ["buyer", "seller", "admin"]) {
      it(`${guardRole} guard ${role === guardRole ? "allows" : "rejects"} role=${role}`, async () => {
        const { res, nextCalled } = await run(guard, { user: { id: "u1", role } });
        if (role === guardRole) {
          assert.equal(nextCalled, true);
        } else {
          assert.equal(nextCalled, false);
          assert.equal(res.statusCode, 403);
          assert.equal(res.body.success, false);
        }
      });
    }
  }

  it("rejects requests without an authenticated user", async () => {
    for (const [, guard] of guards) {
      const { res, nextCalled } = await run(guard, {});
      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 403);
    }
  });

  it("ignores role-like fields outside req.user", async () => {
    const req = {
      user: { id: "u1", role: "buyer" },
      body: { role: "admin" },
      query: { role: "admin" },
      params: { role: "admin" },
      headers: { "x-role": "admin" },
    };
    const { res, nextCalled } = await run(verifyAdmin, req);
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
  });
});

describe("verifyOwnership", () => {
  const asOwner = verifyOwnership(async () => "owner-1");
  const asMissing = verifyOwnership(async () => null);

  it("allows the resource owner", async () => {
    const { nextCalled } = await run(asOwner, { user: { id: "owner-1", role: "buyer" } });
    assert.equal(nextCalled, true);
  });

  it("rejects a different user with 403", async () => {
    const { res, nextCalled } = await run(asOwner, { user: { id: "other", role: "seller" } });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
  });

  it("allows an admin bypass", async () => {
    const { nextCalled } = await run(asOwner, { user: { id: "admin-1", role: "admin" } });
    assert.equal(nextCalled, true);
  });

  it("returns 404 when the resource is missing", async () => {
    const { res, nextCalled } = await run(asMissing, { user: { id: "owner-1", role: "buyer" } });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 404);
  });

  it("returns 404 for missing resources even for admins", async () => {
    const { res, nextCalled } = await run(asMissing, { user: { id: "admin-1", role: "admin" } });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 404);
  });

  it("forwards resolver errors to next(err)", async () => {
    const failure = new Error("resolver boom");
    const guard = verifyOwnership(async () => {
      throw failure;
    });
    const { nextCalled, nextError } = await run(guard, { user: { id: "u1", role: "buyer" } });
    assert.equal(nextCalled, true);
    assert.equal(nextError, failure);
  });
});

describe("verifyToken header handling", () => {
  it("rejects a missing Authorization header with 401", async () => {
    const { res, nextCalled } = await run(verifyToken, { headers: {} });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  it("rejects a non-Bearer Authorization header with 401", async () => {
    const { res, nextCalled } = await run(verifyToken, {
      headers: { authorization: "Token abc123" },
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  it("rejects an empty Bearer token with 401", async () => {
    const { res, nextCalled } = await run(verifyToken, {
      headers: { authorization: "Bearer " },
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  it("rejects a garbage Bearer token with 401", async () => {
    const { res, nextCalled } = await run(verifyToken, {
      headers: { authorization: "Bearer garbage.token.here" },
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.success, false);
  });
});
