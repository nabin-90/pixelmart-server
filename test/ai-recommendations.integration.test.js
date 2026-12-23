import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";

// Integration tests for AI product recommendations (Phase 15F-A).
// Real Express app + real database catalog; Gemini is replaced by
// an injected fake client (no network, no real keys) that captures
// the exact request, letting tests verify the model receives only
// real public products and that returned cards come from MongoDB
// data — never from model text. Fixtures deleted in after().

let appServer;
let base;
let db;
let closeDB;
let envModule;
let setGeminiClientForTesting;
let getAiRecommendations;
let users = {};
let products = {};
let alphaFileId;

const stamp = Date.now();
const emails = {
  seller: `phase15f.seller.${stamp}@example.com`,
  blockedSeller: `phase15f.blocked.${stamp}@example.com`,
};

let handler;
let capturedParams = [];
const fakeClient = {
  models: {
    generateContent: async (params) => {
      capturedParams.push(params);
      return handler(params);
    },
  },
};

function catalogFromContents(contents) {
  const marker = "PixelMart catalog (JSON):\n";
  const start = contents.indexOf(marker);
  return JSON.parse(contents.slice(start + marker.length));
}

async function reqPost(body) {
  const res = await fetch(base + "/api/ai/recommendations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

let slugCounter = 0;
function makeProduct(seller, name, status = "approved", extra = {}) {
  slugCounter += 1;
  const now = new Date();
  return {
    name,
    slug: `phase15f-${slugCounter}-${stamp}`,
    shortDescription: "AI recommendation test product",
    description: "A modern dashboard UI kit with dark mode and charts",
    categoryId: new ObjectId(),
    categoryName: "UI Kits",
    thumbnail: "https://example.com/thumb.jpg",
    previewImages: [],
    regularPrice: 49,
    discountPrice: 39,
    finalPrice: 39,
    tags: ["dashboard", "ui"],
    software: "Figma",
    fileType: "ZIP",
    fileSize: 2048,
    averageRating: 4.5,
    reviewCount: 7,
    totalSales: 3,
    sellerId: seller._id,
    sellerName: seller.name,
    status,
    rejectionReason: null,
    archivedAt: null,
    digitalFile: null,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

before(async () => {
  const app = (await import("../src/app.js")).default;
  const dbModule = await import("../src/config/db.js");
  ({ closeDB } = dbModule);
  db = await dbModule.connectDB();
  envModule = await import("../src/config/env.js");
  ({ setGeminiClientForTesting } = await import("../src/services/gemini.service.js"));
  ({ getAiRecommendations } = await import("../src/services/ai-recommendations.service.js"));

  const now = new Date();
  const makeUser = (name, email, role, status = "active") => ({
    name, email, emailVerified: false, image: "https://example.com/avatar.jpg",
    bio: `${name} bio`, role, status, createdAt: now, updatedAt: now,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Phase15F Seller", emails.seller, "seller"),
    makeUser("Phase15F Blocked Seller", emails.blockedSeller, "seller", "blocked"),
  ]);
  const byEmail = {};
  for (const id of Object.values(inserted.insertedIds)) {
    const doc = await db.collection("user").findOne({ _id: id });
    byEmail[doc.email] = doc;
  }
  users = { seller: byEmail[emails.seller], blockedSeller: byEmail[emails.blockedSeller] };

  alphaFileId = new ObjectId();
  const insertedProducts = await db.collection("products").insertMany([
    makeProduct(users.seller, "Phase15F Dashboard UI Kit", "approved", {
      digitalFile: { fileId: alphaFileId, originalName: "secret.zip", mimeType: "application/zip", sizeBytes: 10, uploadedAt: now },
    }),
    makeProduct(users.seller, "Phase15F Icon Pack", "approved"),
    makeProduct(users.seller, "Phase15F Pending Template", "pending"),
    makeProduct(users.blockedSeller, "Phase15F Blocked Seller Kit", "approved"),
  ]);
  const byName = {};
  for (const id of Object.values(insertedProducts.insertedIds)) {
    const doc = await db.collection("products").findOne({ _id: id });
    byName[doc.name] = doc;
  }
  products = {
    alpha: byName["Phase15F Dashboard UI Kit"],
    beta: byName["Phase15F Icon Pack"],
    pending: byName["Phase15F Pending Template"],
    blocked: byName["Phase15F Blocked Seller Kit"],
  };

  handler = async () => ({
    text: JSON.stringify({
      reply: "The Dashboard UI Kit matches your dashboard request.",
      recommendedIds: [
        String(products.alpha._id),
        "0123456789abcdef01234567", // hallucinated id must be dropped
        String(products.beta._id),
        String(products.alpha._id), // duplicate must be deduped
      ],
    }),
  });
  setGeminiClientForTesting(fakeClient);

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    setGeminiClientForTesting(undefined);
    await db.collection("products").deleteMany({
      _id: { $in: Object.values(products).map((p) => p._id) },
    });
    await db.collection("user").deleteMany({
      _id: { $in: Object.values(users).map((u) => u._id) },
    });
  } finally {
    appServer?.close();
    await closeDB?.();
  }
});

describe("request validation", () => {
  it("rejects empty, oversized, non-string, malformed and extra-field bodies with 400", async () => {
    for (const body of [
      {},
      { message: "" },
      { message: "   " },
      { message: 42 },
      { message: null },
      { message: "x".repeat(501) },
      { message: "valid request", unexpected: true },
      ["not", "an", "object"],
    ]) {
      const { status } = await reqPost(body);
      assert.equal(status, 400, JSON.stringify(body).slice(0, 60));
    }
  });
});

describe("recommendation flow", () => {
  it("sends only real public catalog context and returns verified cards", async () => {
    capturedParams = [];
    handler = async () => ({
      text: JSON.stringify({
        reply: "The Dashboard UI Kit matches your dashboard request.",
        recommendedIds: [
          String(products.alpha._id),
          "0123456789abcdef01234567",
          String(products.beta._id),
          String(products.alpha._id),
        ],
      }),
    });

    const { status, body } = await reqPost({
      message: "I need a modern dashboard UI kit for my project",
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.data.reply, "The Dashboard UI Kit matches your dashboard request.");
    assert.deepEqual(
      body.data.recommendations.map((r) => r.id),
      [String(products.alpha._id), String(products.beta._id)]
    );
    // Cards carry real server data, not model-invented detail.
    const alpha = body.data.recommendations[0];
    assert.equal(alpha.name, "Phase15F Dashboard UI Kit");
    assert.equal(alpha.finalPrice, 39);
    assert.equal(alpha.averageRating, 4.5);
    assert.ok(!JSON.stringify(alpha).includes(String(alphaFileId)));

    // The model saw exactly the public catalog: approved products
    // from active sellers only, public fields only, no file ids.
    assert.equal(capturedParams.length, 1);
    const params = capturedParams[0];
    assert.equal(params.model, envModule.env.geminiModel);
    assert.equal(params.config.responseMimeType, "application/json");
    assert.ok(params.contents.includes("modern dashboard UI kit"));
    const catalog = catalogFromContents(params.contents);
    const ids = catalog.map((p) => p.id);
    assert.ok(ids.includes(String(products.alpha._id)));
    assert.ok(!ids.includes(String(products.pending._id)), "pending excluded");
    assert.ok(!ids.includes(String(products.blocked._id)), "blocked seller excluded");
    assert.ok(!params.contents.includes(String(alphaFileId)), "file id never sent");
    assert.ok(!params.contents.includes("secret.zip"), "file name never sent");
    const entry = catalog.find((p) => p.id === String(products.alpha._id));
    assert.equal(entry.finalPrice, 39);
    assert.equal(entry.sellerName, "Phase15F Seller");
  });

  it("never returns more than 4 recommendations", async () => {
    handler = async (params) => {
      const catalog = catalogFromContents(params.contents);
      // Offer every catalog id twice (duplicates galore); the
      // service must dedupe and cap at 4.
      const ids = catalog.map((p) => p.id);
      return {
        text: JSON.stringify({
          reply: "Several options.",
          recommendedIds: [...ids, ...ids],
        }),
      };
    };
    const { status, body } = await reqPost({ message: "show me anything digital" });
    assert.equal(status, 200);
    assert.ok(body.data.recommendations.length <= 4);
    assert.equal(
      new Set(body.data.recommendations.map((r) => r.id)).size,
      body.data.recommendations.length
    );
  });

  it("empty model result yields the honest no-match reply", async () => {
    handler = async () => ({
      text: JSON.stringify({ reply: "Here are results anyway", recommendedIds: [] }),
    });
    const { status, body } = await reqPost({ message: "I need a CNC machine part" });
    assert.equal(status, 200);
    assert.deepEqual(body.data.recommendations, []);
    assert.match(body.data.reply, /couldn't find a suitable product/i);
  });

  it("unparseable model output falls back safely with no fabricated recommendations", async () => {
    handler = async () => ({ text: "this is not json at all" });
    const { status, body } = await reqPost({ message: "dashboard kit please" });
    assert.equal(status, 200);
    assert.deepEqual(body.data.recommendations, []);
    assert.match(body.data.reply, /couldn't generate recommendations/i);
  });
});

describe("configuration and provider failures", () => {
  it("missing Gemini configuration responds 503", async () => {
    setGeminiClientForTesting(null);
    try {
      const { status, body } = await reqPost({ message: "dashboard kit" });
      assert.equal(status, 503);
      assert.ok(!JSON.stringify(body).includes("GEMINI_API_KEY"));
    } finally {
      setGeminiClientForTesting(fakeClient);
    }
  });

  it("provider failure responds 502 without internal details", async () => {
    handler = async () => {
      throw new Error("provider exploded with internal detail");
    };
    const { status, body } = await reqPost({ message: "dashboard kit" });
    assert.equal(status, 502);
    assert.ok(!JSON.stringify(body).includes("provider exploded"));
  });

  it("model timeout responds 502 (service level, short deadline)", async () => {
    handler = () => new Promise(() => {}); // never resolves
    await assert.rejects(
      () => getAiRecommendations({ message: "dashboard kit" }, { timeoutMs: 60 }),
      (err) => err.statusCode === 502
    );
  });
});

describe("transient provider retries", () => {
  const successPayload = async () => ({
    text: JSON.stringify({
      reply: "Recovered after retry.",
      recommendedIds: [String(products.beta._id)],
    }),
  });
  const providerError = (status, extra = {}) =>
    Object.assign(new Error(`provider ${status} detail`), { status, ...extra });

  it("first attempt 503, second succeeds", async () => {
    capturedParams = [];
    let calls = 0;
    handler = async () => {
      calls += 1;
      if (calls === 1) throw providerError(503);
      return successPayload();
    };
    const { status, body } = await reqPost({ message: "dashboard kit" });
    assert.equal(status, 200);
    assert.equal(calls, 2);
    assert.equal(body.data.recommendations[0].id, String(products.beta._id));
  });

  it("first attempts 429, later succeeds within 3 total attempts", async () => {
    let calls = 0;
    handler = async () => {
      calls += 1;
      if (calls <= 2) throw providerError(429);
      return successPayload();
    };
    const { status } = await reqPost({ message: "dashboard kit" });
    assert.equal(status, 200);
    assert.equal(calls, 3);
  });

  it("all attempts failing transiently exhausts to the safe 502", async () => {
    let calls = 0;
    handler = async () => {
      calls += 1;
      throw providerError(503);
    };
    const { status, body } = await reqPost({ message: "dashboard kit" });
    assert.equal(status, 502);
    assert.equal(calls, 3);
    assert.ok(!JSON.stringify(body).includes("provider 503 detail"));
  });

  it("permanent 400 (e.g. invalid key) is never retried", async () => {
    let calls = 0;
    handler = async () => {
      calls += 1;
      throw providerError(400);
    };
    const { status } = await reqPost({ message: "dashboard kit" });
    assert.equal(status, 502);
    assert.equal(calls, 1);
  });

  it("Retry-After header is honored before the retry", async () => {
    let calls = 0;
    handler = async () => {
      calls += 1;
      if (calls === 1) {
        throw providerError(429, { headers: { "retry-after": "1" } });
      }
      return successPayload();
    };
    const started = Date.now();
    const { status } = await reqPost({ message: "dashboard kit" });
    const elapsed = Date.now() - started;
    assert.equal(status, 200);
    assert.equal(calls, 2);
    assert.ok(elapsed >= 900, `waited for Retry-After (elapsed ${elapsed}ms)`);
  });

  it("no retry is attempted after the overall deadline", async () => {
    let calls = 0;
    handler = async () => {
      calls += 1;
      throw providerError(503, { headers: { "retry-after": "60" } });
    };
    const started = Date.now();
    await assert.rejects(
      () => getAiRecommendations({ message: "dashboard kit" }, { timeoutMs: 300 }),
      (err) => err.statusCode === 502
    );
    assert.ok(Date.now() - started < 2000, "bounded by the deadline");
    assert.equal(calls, 1);
  });
});
