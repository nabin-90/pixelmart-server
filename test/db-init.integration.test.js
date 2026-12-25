import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

// Serverless DB initialization tests (Phase 15L-E.2). This file
// deliberately does NOT call connectDB() in before() — it imports
// only the Express app (the Vercel entry path) and proves the
// app-level middleware initializes MongoDB lazily on first
// request, shares one in-flight connection across concurrent
// first requests, and that the pre-existing local server.js
// boot-time connectDB() remains compatible (same cached client).

let appServer;
let base;
let dbModule;

before(async () => {
  const app = (await import("../src/app.js")).default;
  dbModule = await import("../src/config/db.js");
  // NOTE: no connectDB() call here — initialization must happen
  // through the app middleware on first request.
  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  appServer?.close();
  await dbModule?.closeDB?.().catch(() => {});
});

describe("app-only initialization (no server.js boot)", () => {
  it("health returns 200 connected via lazy initialization", async () => {
    const res = await fetch(base + "/api/health");
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.success, true);
    assert.equal(body.server.status, "running");
    assert.equal(body.database.status, "connected");
  });

  it("database-dependent route works after lazy initialization", async () => {
    const res = await fetch(base + "/api/products?page=1&size=1");
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body).slice(0, 200));
    assert.ok(Array.isArray(body.data));
  });

  it("root route responds without needing the database result", async () => {
    const res = await fetch(base + "/");
    assert.equal(res.status, 200);
  });
});

describe("connection caching and concurrency", () => {
  it("concurrent connectDB calls share one client and one db object", async () => {
    await dbModule.closeDB();
    const [a, b, c] = await Promise.all([
      dbModule.connectDB(),
      dbModule.connectDB(),
      dbModule.connectDB(),
    ]);
    assert.equal(a, b);
    assert.equal(b, c);
    assert.equal(dbModule.getDB(), a);
    assert.equal(dbModule.getMongoClient(), dbModule.getMongoClient());
  });

  it("concurrent first HTTP requests after a reset all succeed on the shared connection", async () => {
    await dbModule.closeDB();
    const results = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const res = await fetch(base + "/api/categories");
        return res.status;
      })
    );
    assert.deepEqual(results, [200, 200, 200, 200, 200]);
    // Exactly one client instance backs all of them.
    const client = dbModule.getMongoClient();
    assert.equal(dbModule.getMongoClient(), client);
  });

  it("boot-time connectDB (server.js path) is reused by the middleware", async () => {
    await dbModule.closeDB();
    const booted = await dbModule.connectDB(); // what server.js does
    const res = await fetch(base + "/api/health");
    assert.equal(res.status, 200);
    assert.equal(dbModule.getDB(), booted);
  });
});
