import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";

import { ObjectId } from "mongodb";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

// Integration tests for categories + products. Runs the real Express
// app in-process against the real (pixelmart) database, with a local
// test JWKS server issuing Ed25519 tokens for disposable test users
// inserted directly into the user collection. All test users and
// products are deleted in after(). Seeded categories intentionally
// remain (they are the Phase 5A deliverable, not test data).
const KID = "phase5-test-key";

let jwksServer;
let appServer;
let base;
let privateKey;
let db;
let closeDB;
let seedCategories;
let users = {};
let categories = {};
let productIds = {};

const stamp = Date.now();
const emails = {
  seller1: `phase5.seller1.${stamp}@example.com`,
  seller2: `phase5.seller2.${stamp}@example.com`,
  admin: `phase5.admin.${stamp}@example.com`,
  buyer: `phase5.buyer.${stamp}@example.com`,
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

// Approval now requires an uploaded digital file (Phase 13B);
// attach a placeholder file record directly in MongoDB for
// fixtures whose subject is not the approval gate itself.
async function attachFakeDigitalFile(productId) {
  await db.collection("products").updateOne(
    { _id: new ObjectId(productId) },
    {
      $set: {
        digitalFile: {
          fileId: new ObjectId(),
          originalName: "test-file.zip",
          mimeType: "application/zip",
          sizeBytes: 1024,
          uploadedAt: new Date(),
        },
      },
    }
  );
}

function validProduct(overrides = {}) {
  return {
    name: "Alpha UI Kit Pro",
    shortDescription: "A complete UI kit for web apps",
    description: "A complete UI kit with components, screens and design tokens for modern web applications.",
    categoryId: String(categories.uiKits._id),
    thumbnail: "https://example.com/thumb.jpg",
    previewImages: ["https://example.com/preview-1.jpg"],
    regularPrice: 100,
    discountPrice: 60,
    tags: ["UI", "Figma"],
    software: "Figma",
    fileType: "zip",
    fileSize: 45600000,
    ...overrides,
  };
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
  // Must be set before importing app modules (dotenv does not override).
  process.env.BETTER_AUTH_URL = `http://127.0.0.1:${jwksServer.address().port}`;

  const app = (await import("../src/app.js")).default;
  ({ closeDB } = await import("../src/config/db.js"));
  const dbModule = await import("../src/config/db.js");
  const categoryService = await import("../src/services/category.service.js");
  seedCategories = categoryService.seedCategories;

  const database = await dbModule.connectDB();
  db = database;
  await seedCategories();

  const categoryDocs = await db.collection("categories").find({}).toArray();
  const bySlug = Object.fromEntries(categoryDocs.map((c) => [c.slug, c]));
  categories = {
    websiteTemplates: bySlug["website-templates"],
    uiKits: bySlug["ui-kits"],
    sourceCode: bySlug["source-code"],
    graphics: bySlug["graphics"],
    illustrations: bySlug["illustrations"],
    ebooks: bySlug["ebooks"],
    presentations: bySlug["presentation-templates"],
  };

  const now = new Date();
  const makeUser = (name, email, role) => ({
    name,
    email,
    emailVerified: false,
    role,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  const inserted = await db.collection("user").insertMany([
    makeUser("Test Seller One", emails.seller1, "seller"),
    makeUser("Test Seller Two", emails.seller2, "seller"),
    makeUser("Test Admin", emails.admin, "admin"),
    makeUser("Test Buyer", emails.buyer, "buyer"),
  ]);
  const docs = Object.values(inserted.insertedIds).map((id) =>
    inserted.acknowledged ? id : id
  );
  const byEmail = {};
  for (const id of docs) {
    const doc = await db.collection("user").findOne({ _id: id });
    byEmail[doc.email] = doc;
  }
  users = {
    seller1: byEmail[emails.seller1],
    seller2: byEmail[emails.seller2],
    admin: byEmail[emails.admin],
    buyer: byEmail[emails.buyer],
  };

  appServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => appServer.once("listening", resolve));
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  try {
    const sellerObjectIds = [users.seller1._id, users.seller2._id];
    await db.collection("products").deleteMany({ sellerId: { $in: sellerObjectIds } });
    await db
      .collection("user")
      .deleteMany({ _id: { $in: Object.values(users).map((u) => u._id) } });
  } finally {
    appServer?.close();
    jwksServer?.close();
    await closeDB?.();
  }
});

describe("categories", () => {
  it("seeding is idempotent (no duplicate slugs)", async () => {
    const again = await seedCategories();
    assert.equal(again.inserted, 0);
    const docs = await db.collection("categories").find({}).toArray();
    assert.equal(docs.length, 7);
    assert.equal(new Set(docs.map((d) => d.slug)).size, 7);
    for (const doc of docs) {
      assert.ok(doc.name && doc.slug && doc.isActive === true && Number.isInteger(doc.sortOrder));
    }
  });

  it("GET /api/categories returns active categories sorted", async () => {
    const { status, body } = await req("GET", "/api/categories");
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.equal(body.data.length, 7);
    const slugs = body.data.map((c) => c.slug);
    assert.deepEqual(slugs, [
      "website-templates",
      "ui-kits",
      "source-code",
      "graphics",
      "illustrations",
      "ebooks",
      "presentation-templates",
    ]);
  });
});

describe("seller product CRUD + validation", () => {
  it("seller creates a product; server-owned fields cannot be spoofed", async () => {
    const token = await tokenFor(users.seller1);
    const { status, body } = await req("POST", "/api/seller/products", {
      token,
      body: validProduct({
        sellerId: String(users.seller2._id),
        status: "approved",
        totalSales: 999,
        averageRating: 5,
        rejectionReason: "spoof",
        finalPrice: 1,
      }),
    });
    assert.equal(status, 201, JSON.stringify(body));
    const p = body.data;
    productIds.A = p.id;
    assert.equal(p.sellerId, String(users.seller1._id));
    assert.equal(p.sellerName, "Test Seller One");
    assert.equal(p.status, "pending");
    assert.equal(p.finalPrice, 60);
    assert.equal(p.regularPrice, 100);
    assert.equal(p.discountPrice, 60);
    await attachFakeDigitalFile(p.id);
    assert.equal(p.slug, "alpha-ui-kit-pro");
    assert.equal(p.categoryName, "UI Kits");
    assert.equal(p.categoryId, String(categories.uiKits._id));
    assert.deepEqual(p.tags, ["ui", "figma"]);
    assert.equal(p.fileType, "ZIP");
    assert.equal(p.averageRating, 0);
    assert.equal(p.totalSales, 0);
    assert.equal(p.rejectionReason, null);
  });

  it("duplicate names get unique slugs", async () => {
    const token = await tokenFor(users.seller2);
    const { status, body } = await req("POST", "/api/seller/products", {
      token,
      body: validProduct({ name: "Alpha UI Kit Pro", discountPrice: null }),
    });
    assert.equal(status, 201, JSON.stringify(body));
    productIds.dup = body.data.id;
    assert.equal(body.data.slug, "alpha-ui-kit-pro-2");
    assert.equal(body.data.finalPrice, 100);
  });

  it("rejects invalid category, URL, and price inputs", async () => {
    const token = await tokenFor(users.seller1);
    const cases = [
      ["nonexistent category", validProduct({ categoryId: new ObjectId().toString() })],
      ["malformed categoryId", validProduct({ categoryId: "abc" })],
      ["invalid thumbnail URL", validProduct({ thumbnail: "not-a-url" })],
      ["non-http preview URL", validProduct({ previewImages: ["ftp://example.com/x.jpg"] })],
      ["negative price", validProduct({ regularPrice: -5 })],
      ["discount >= regular", validProduct({ regularPrice: 50, discountPrice: 50 })],
      ["missing name", validProduct({ name: "" })],
      ["missing description", validProduct({ description: undefined })],
    ];
    for (const [label, body] of cases) {
      const { status } = await req("POST", "/api/seller/products", { token, body });
      assert.equal(status, 400, `${label}: expected 400 got ${status}`);
    }
  });

  it("buyer role cannot create seller products (403)", async () => {
    const token = await tokenFor(users.buyer);
    const { status } = await req("POST", "/api/seller/products", { token, body: validProduct() });
    assert.equal(status, 403);
  });

  it("seller cannot self-approve via the admin route (403)", async () => {
    const token = await tokenFor(users.seller1);
    const { status } = await req("PATCH", `/api/admin/products/${productIds.A}/approve`, { token, body: {} });
    assert.equal(status, 403);
  });

  it("seller cannot access another seller's product (403)", async () => {
    const token = await tokenFor(users.seller2);
    const getRes = await req("GET", `/api/seller/products/${productIds.A}`, { token });
    assert.equal(getRes.status, 403);
    const patchRes = await req("PATCH", `/api/seller/products/${productIds.A}`, { token, body: { regularPrice: 1 } });
    assert.equal(patchRes.status, 403);
    const delRes = await req("DELETE", `/api/seller/products/${productIds.A}`, { token });
    assert.equal(delRes.status, 403);
  });

  it("seller list returns only own products", async () => {
    const token = await tokenFor(users.seller1);
    const { status, body } = await req("GET", "/api/seller/products", { token });
    assert.equal(status, 200);
    assert.ok(body.data.every((p) => p.sellerId === String(users.seller1._id)));
    assert.ok(body.data.some((p) => p.id === productIds.A));
    assert.ok(!body.data.some((p) => p.id === productIds.dup));
  });
});

describe("admin review flow", () => {
  it("rejection requires a reason, then stores it for owner/admin only", async () => {
    const sellerToken = await tokenFor(users.seller1);

    const created = await req("POST", "/api/seller/products", {
      token: sellerToken,
      body: validProduct({
        name: "Beta Ebook Guide",
        categoryId: String(categories.ebooks._id),
        categoryName: "Spoofed Name",
        regularPrice: 20,
        discountPrice: null,
        software: "PDF Reader",
        fileType: "pdf",
        tags: ["guide"],
      }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    productIds.B = created.body.data.id;
    await attachFakeDigitalFile(productIds.B);
    assert.equal(created.body.data.categoryName, "Ebooks");

    const adminToken = await tokenFor(users.admin);
    const noReason = await req("PATCH", `/api/admin/products/${productIds.B}/reject`, {
      token: adminToken,
      body: {},
    });
    assert.equal(noReason.status, 400);

    const blankReason = await req("PATCH", `/api/admin/products/${productIds.B}/reject`, {
      token: adminToken,
      body: { reason: "   " },
    });
    assert.equal(blankReason.status, 400);

    const rejected = await req("PATCH", `/api/admin/products/${productIds.B}/reject`, {
      token: adminToken,
      body: { reason: "Needs better screenshots" },
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.data.status, "rejected");
    assert.equal(rejected.body.data.rejectionReason, "Needs better screenshots");

    const pub = await req("GET", `/api/products/${productIds.B}`);
    assert.equal(pub.status, 404);

    const own = await req("GET", `/api/seller/products/${productIds.B}`, { token: sellerToken });
    assert.equal(own.status, 200);
    assert.equal(own.body.data.rejectionReason, "Needs better screenshots");
  });

  it("important update resets status to pending and clears rejection reason", async () => {
    const sellerToken = await tokenFor(users.seller1);
    const patched = await req("PATCH", `/api/seller/products/${productIds.B}`, {
      token: sellerToken,
      body: { description: "A thoroughly revised ebook guide with new screenshots and examples." },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.data.status, "pending");
    assert.equal(patched.body.data.rejectionReason, null);
  });

  it("admin approves pending products; approving again conflicts", async () => {
    const adminToken = await tokenFor(users.admin);
    const approveB = await req("PATCH", `/api/admin/products/${productIds.B}/approve`, { token: adminToken, body: {} });
    assert.equal(approveB.status, 200);
    assert.equal(approveB.body.data.status, "approved");

    const approveA = await req("PATCH", `/api/admin/products/${productIds.A}/approve`, { token: adminToken, body: {} });
    assert.equal(approveA.status, 200);
    assert.equal(approveA.body.data.status, "approved");

    const again = await req("PATCH", `/api/admin/products/${productIds.A}/approve`, { token: adminToken, body: {} });
    assert.equal(again.status, 409);
  });

  it("important update of an approved product resets it to pending", async () => {
    const sellerToken = await tokenFor(users.seller1);
    const patched = await req("PATCH", `/api/seller/products/${productIds.A}`, {
      token: sellerToken,
      body: { regularPrice: 100 },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.data.status, "pending");

    const pub = await req("GET", `/api/products/${productIds.A}`);
    assert.equal(pub.status, 404);

    const adminToken = await tokenFor(users.admin);
    const reApproved = await req("PATCH", `/api/admin/products/${productIds.A}/approve`, { token: adminToken, body: {} });
    assert.equal(reApproved.status, 200);
    assert.equal(reApproved.body.data.status, "approved");
  });

  it("admin list filters by status and rejects invalid filters", async () => {
    const adminToken = await tokenFor(users.admin);
    const pending = await req("GET", "/api/admin/products?status=pending", { token: adminToken });
    assert.equal(pending.status, 200);
    assert.ok(pending.body.data.every((p) => p.status === "pending"));

    const bogus = await req("GET", "/api/admin/products?status=bogus", { token: adminToken });
    assert.equal(bogus.status, 400);
  });
});

describe("public fixtures + archive/delete", () => {
  it("creates and approves fixture products C and D, then archives D", async () => {
    const seller2Token = await tokenFor(users.seller2);
    const adminToken = await tokenFor(users.admin);

    const c = await req("POST", "/api/seller/products", {
      token: seller2Token,
      body: validProduct({
        name: "Gamma Code Starter",
        categoryId: String(categories.sourceCode._id),
        regularPrice: 200,
        discountPrice: 150,
        software: "VS Code",
        fileType: "ZIP",
        tags: ["code", "starter"],
      }),
    });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    productIds.C = c.body.data.id;

    const d = await req("POST", "/api/seller/products", {
      token: seller2Token,
      body: validProduct({
        name: "Delta Website Template",
        categoryId: String(categories.websiteTemplates._id),
        regularPrice: 80,
        discountPrice: null,
        software: "HTML",
        fileType: "ZIP",
        tags: ["template"],
      }),
    });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    productIds.D = d.body.data.id;
    await attachFakeDigitalFile(productIds.C);
    await attachFakeDigitalFile(productIds.D);

    for (const id of [productIds.C, productIds.D]) {
      const approved = await req("PATCH", `/api/admin/products/${id}/approve`, { token: adminToken, body: {} });
      assert.equal(approved.status, 200);
    }

    // Fixture counters (test-only direct DB writes; production code never accepts these from clients)
    await db.collection("products").updateOne({ _id: new ObjectId(productIds.A) }, { $set: { averageRating: 4.8, totalSales: 5 } });
    await db.collection("products").updateOne({ _id: new ObjectId(productIds.B) }, { $set: { averageRating: 4.9, totalSales: 50 } });
    await db.collection("products").updateOne({ _id: new ObjectId(productIds.C) }, { $set: { averageRating: 3.5, totalSales: 100 } });
    await db.collection("products").updateOne({ _id: new ObjectId(productIds.D) }, { $set: { averageRating: 5, totalSales: 999 } });

    // Seller deletes own product -> archived, publicly invisible
    const deleted = await req("DELETE", `/api/seller/products/${productIds.D}`, { token: seller2Token });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.data.status, "archived");

    const pub = await req("GET", `/api/products/${productIds.D}`);
    assert.equal(pub.status, 404);
  });
});

describe("public product API", () => {
  const slugsOf = (data) => data.map((p) => p.slug);

  // NOTE: the shared test database may contain approved products
  // from outside this suite (e.g. manually created fixtures), so
  // public-list assertions are fixture-relative (inclusion,
  // exclusion, relative order) rather than exact-list equality.
  const FIXTURE_SLUGS = ["alpha-ui-kit-pro", "beta-ebook-guide", "gamma-code-starter"];
  const assertSlugsInOrder = (actual, expectedInOrder) => {
    const indices = expectedInOrder.map((slug) => actual.indexOf(slug));
    assert.ok(indices.every((i) => i >= 0), `missing fixture in ${JSON.stringify(actual)}`);
    for (let i = 1; i < indices.length; i += 1) {
      assert.ok(indices[i - 1] < indices[i], `order violated in ${JSON.stringify(actual)}`);
    }
  };

  it("lists only approved products", async () => {
    const { status, body } = await req("GET", "/api/products");
    assert.equal(status, 200);
    const slugs = slugsOf(body.data);
    for (const slug of FIXTURE_SLUGS) assert.ok(slugs.includes(slug), slug);
    assert.ok(!slugs.includes("delta-website-template"), "archived fixture hidden");
    assert.ok(!slugs.includes("alpha-ui-kit-pro-2"), "pending duplicate hidden");
  });

  it("searches name, tags, software, and seller name", async () => {
    const byName = await req("GET", "/api/products?search=alpha");
    assert.ok(slugsOf(byName.body.data).includes("alpha-ui-kit-pro"));
    assert.ok(!slugsOf(byName.body.data).includes("beta-ebook-guide"));

    const byTag = await req("GET", "/api/products?search=FIGMA");
    assert.ok(slugsOf(byTag.body.data).includes("alpha-ui-kit-pro"));
    assert.ok(!slugsOf(byTag.body.data).includes("beta-ebook-guide"));

    const bySoftware = await req("GET", "/api/products?search=vs%20code");
    assert.ok(slugsOf(bySoftware.body.data).includes("gamma-code-starter"));
    assert.ok(!slugsOf(bySoftware.body.data).includes("alpha-ui-kit-pro"));

    const bySeller = await req("GET", "/api/products?search=Test%20Seller%20Two");
    assert.ok(slugsOf(bySeller.body.data).includes("gamma-code-starter"));
    assert.ok(!slugsOf(bySeller.body.data).includes("alpha-ui-kit-pro"));
  });

  it("filters by category slug and id", async () => {
    const bySlug = await req("GET", "/api/products?category=ui-kits");
    assert.ok(slugsOf(bySlug.body.data).includes("alpha-ui-kit-pro"));
    assert.ok(bySlug.body.data.every((p) => p.categoryName === "UI Kits"));

    const byId = await req("GET", `/api/products?categoryId=${categories.ebooks._id}`);
    assert.ok(slugsOf(byId.body.data).includes("beta-ebook-guide"));
    assert.ok(byId.body.data.every((p) => p.categoryId === String(categories.ebooks._id)));

    const bogusSlug = await req("GET", "/api/products?category=nope");
    assert.equal(bogusSlug.status, 400);

    const bogusId = await req("GET", "/api/products?categoryId=abc");
    assert.equal(bogusId.status, 400);
  });

  it("filters by effective price, rating, and file type", async () => {
    // A finalPrice is 60 (discount), regularPrice is 100
    const priceWindow = await req("GET", "/api/products?minPrice=55&maxPrice=65");
    assert.deepEqual(slugsOf(priceWindow.body.data), ["alpha-ui-kit-pro"]);

    const rating = await req("GET", "/api/products?minRating=4.5");
    assert.deepEqual(new Set(slugsOf(rating.body.data)), new Set(["alpha-ui-kit-pro", "beta-ebook-guide"]));

    const pdf = await req("GET", "/api/products?fileType=pdf");
    assert.deepEqual(slugsOf(pdf.body.data), ["beta-ebook-guide"]);
  });

  it("combined search + filters work together", async () => {
    const { status, body } = await req(
      "GET",
      "/api/products?category=ui-kits&minPrice=50&minRating=4&fileType=ZIP&sort=price-low-to-high"
    );
    assert.equal(status, 200);
    assert.deepEqual(slugsOf(body.data), ["alpha-ui-kit-pro"]);
  });

  it("sorting modes work", async () => {
    const low = await req("GET", "/api/products?sort=price-low-to-high");
    assertSlugsInOrder(slugsOf(low.body.data), ["beta-ebook-guide", "alpha-ui-kit-pro", "gamma-code-starter"]);

    const high = await req("GET", "/api/products?sort=price-high-to-low");
    assertSlugsInOrder(slugsOf(high.body.data), ["gamma-code-starter", "alpha-ui-kit-pro", "beta-ebook-guide"]);

    const recent = await req("GET", "/api/products?sort=recently-added");
    assertSlugsInOrder(slugsOf(recent.body.data), ["gamma-code-starter", "beta-ebook-guide", "alpha-ui-kit-pro"]);

    const best = await req("GET", "/api/products?sort=best-selling");
    assertSlugsInOrder(slugsOf(best.body.data), ["gamma-code-starter", "beta-ebook-guide", "alpha-ui-kit-pro"]);
  });

  it("rejects invalid query parameters", async () => {
    const cases = [
      "/api/products?sort=bogus",
      "/api/products?minPrice=100&maxPrice=10",
      "/api/products?minRating=9",
      "/api/products?minPrice=-1",
      "/api/products?search=a&search=b",
      "/api/products?search[$ne]=x",
    ];
    for (const path of cases) {
      const { status } = await req("GET", path);
      assert.equal(status, 400, `${path}: expected 400 got ${status}`);
    }
  });

  it("featured returns at most 6 approved, top rated first", async () => {
    const { status, body } = await req("GET", "/api/products/featured");
    assert.equal(status, 200);
    assert.ok(body.data.length <= 6);
    assert.equal(body.data[0].slug, "beta-ebook-guide");
    assert.ok(!slugsOf(body.data).includes("delta-website-template"));
  });

  it("trending sorts by totalSales and excludes archived", async () => {
    const { status, body } = await req("GET", "/api/products/trending");
    assert.equal(status, 200);
    assertSlugsInOrder(slugsOf(body.data), ["gamma-code-starter", "beta-ebook-guide", "alpha-ui-kit-pro"]);
    assert.ok(!slugsOf(body.data).includes("delta-website-template"));
  });

  it("single-product endpoint guards visibility and id format", async () => {
    const ok = await req("GET", `/api/products/${productIds.A}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.slug, "alpha-ui-kit-pro");
    // Phase 8: sellerId is the minimum public seller identity needed
    // to link to /sellers/:id; internal fields stay hidden.
    assert.equal(ok.body.data.sellerId, String(users.seller1._id));
    assert.ok(!("rejectionReason" in ok.body.data));

    const invalid = await req("GET", "/api/products/nope");
    assert.equal(invalid.status, 400);

    const missing = await req("GET", `/api/products/${new ObjectId().toString()}`);
    assert.equal(missing.status, 404);
  });
});

describe("admin archive endpoint", () => {
  it("archiving hides the product publicly but admin still sees it", async () => {
    const adminToken = await tokenFor(users.admin);
    const archived = await req("PATCH", `/api/admin/products/${productIds.C}/archive`, { token: adminToken, body: {} });
    assert.equal(archived.status, 200);
    assert.equal(archived.body.data.status, "archived");

    const pub = await req("GET", `/api/products/${productIds.C}`);
    assert.equal(pub.status, 404);

    const adminList = await req("GET", "/api/admin/products?status=archived", { token: adminToken });
    assert.equal(adminList.status, 200);
    assert.ok(adminList.body.data.some((p) => p.id === productIds.C));
  });
});
