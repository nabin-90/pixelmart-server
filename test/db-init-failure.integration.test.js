import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

// Failure-path tests for serverless DB initialization
// (Phase 15L-E.2): the MongoDB URI is pointed at an unreachable
// local port BEFORE importing the app (dotenv never overrides a
// preset env var), proving health keeps its structured 503 shape
// and ordinary API requests fail safely with a sanitized 503 —
// no connection strings, credentials, or driver details leak.

process.env.MONGODB_URI = "mongodb://127.0.0.1:1/pixelmart";

let appServer;
let base;
let dbModule;

before(async () => {
  const app = (await import("../src/app.js")).default;
  dbModule = await import("../src/config/db.js");
  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  appServer?.close();
  await dbModule?.closeDB?.().catch(() => {});
});

describe("database unavailable", () => {
  it("root route still responds 200 without a database", async () => {
    const res = await fetch(base + "/");
    assert.equal(res.status, 200);
  });

  it("health returns the structured 503 shape; server still reports running", async () => {
    const res = await fetch(base + "/api/health");
    const body = await res.json();
    assert.equal(res.status, 503);
    assert.equal(body.success, false);
    assert.equal(body.server.status, "running");
    assert.equal(body.database.status, "disconnected");
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes("mongodb://"), "no connection string exposed");
    assert.ok(!raw.includes("127.0.0.1:1"), "no driver detail exposed");
  });

  it("stripe webhook keeps its 500 contract when the database is unreachable (so Stripe retries)", async () => {
    const res = await fetch(base + "/api/stripe/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "evt_unreachable", type: "checkout.session.completed", data: { object: {} } }),
    });
    const body = await res.json().catch(() => ({}));
    assert.equal(res.status, 500);
    assert.equal(body.message, "Internal Server Error");
    assert.ok(!JSON.stringify(body).includes("mongodb://"));
  });

  it("ordinary DB-dependent requests fail with sanitized 503 and never reach controllers", async () => {
    const res = await fetch(base + "/api/products");
    const body = await res.json();
    assert.equal(res.status, 503);
    assert.equal(body.success, false);
    assert.equal(body.message, "Internal Server Error");
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes("mongodb://"));
    assert.ok(!raw.includes("connectDB"));
  });
});
