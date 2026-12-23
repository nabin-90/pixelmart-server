import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import {
  buildPagination,
  paginationWindow,
} from "./pagination.service.js";
import { USER_COLLECTION } from "./user.service.js";

export const PRODUCTS_COLLECTION = "products";
// Literal (not an import) to avoid a checkout<->product import cycle;
// must stay in sync with ORDERS_COLLECTION in checkout.service.js.
const ORDERS_COLLECTION_NAME = "orders";
export const PRODUCT_STATUSES = ["pending", "approved", "rejected", "archived"];

// NOTE (Phase 5 limitation): products carry file metadata only
// (fileType / fileSize). No digital file uploads, private storage,
// storage keys, or secure download endpoints exist yet — those are
// reserved for a later phase.
const EDITABLE_FIELDS = [
  "name",
  "shortDescription",
  "description",
  "categoryId",
  "thumbnail",
  "previewImages",
  "regularPrice",
  "discountPrice",
  "tags",
  "software",
  "fileType",
  "fileSize",
];

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function isValidObjectId(value) {
  return typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value);
}

export function buildSlug(name) {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------- Validation (client input is never trusted) ----------

function isSafeHttpUrl(value) {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function validateUrlField(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, `${field} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length > 2000 || !isSafeHttpUrl(trimmed)) {
    throw httpError(400, `${field} must be a valid http(s) URL`);
  }
  return trimmed;
}

function validatePreviewImages(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw httpError(400, "previewImages must be an array of URLs");
  }
  if (value.length > 10) {
    throw httpError(400, "previewImages must contain at most 10 items");
  }
  const seen = new Set();
  const result = [];
  for (const item of value) {
    const url = validateUrlField(item, "previewImages");
    if (!seen.has(url)) {
      seen.add(url);
      result.push(url);
    }
  }
  return result;
}

function validateTags(value) {
  if (!Array.isArray(value)) {
    throw httpError(400, "tags must be an array of strings");
  }
  if (value.length > 20) {
    throw httpError(400, "tags must contain at most 20 items");
  }
  const seen = new Set();
  const result = [];
  for (const tag of value) {
    if (typeof tag !== "string") {
      throw httpError(400, "tags must be an array of strings");
    }
    const normalized = tag.trim().toLowerCase();
    if (!normalized) continue;
    if (normalized.length > 50) {
      throw httpError(400, "Each tag must be at most 50 characters");
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function validatePriceNumber(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw httpError(400, `${field} must be a number`);
  }
  return value;
}

function validateTextField(value, field, { required, max }) {
  if (value === undefined) {
    if (required) throw httpError(400, `${field} is required`);
    return undefined;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, required ? `${field} is required` : `${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw httpError(400, `${field} must be at most ${max} characters`);
  }
  return trimmed;
}

// Validates and normalizes client-supplied product input. Protected
// fields (sellerId, sellerName, slug, categoryName, finalPrice,
// averageRating, totalSales, status, rejectionReason, timestamps)
// are never read from the client — they are derived on the server.
function validateProductInput(body, { partial = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Request body must be a JSON object");
  }

  const values = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (has("name") || !partial) {
    values.name = validateTextField(body.name, "name", { required: true, max: 120 });
    if (!buildSlug(values.name)) {
      throw httpError(400, "name must contain at least one letter or number");
    }
  }

  if (has("shortDescription") || !partial) {
    values.shortDescription = validateTextField(body.shortDescription, "shortDescription", {
      required: true,
      max: 500,
    });
  }

  if (has("description") || !partial) {
    values.description = validateTextField(body.description, "description", {
      required: true,
      max: 20000,
    });
  }

  if (has("categoryId") || !partial) {
    if (!isValidObjectId(body.categoryId)) {
      throw httpError(400, "categoryId must be a valid id");
    }
    values.categoryId = body.categoryId;
  }

  if (has("thumbnail") || !partial) {
    values.thumbnail = validateUrlField(body.thumbnail, "thumbnail");
  }

  if (has("previewImages")) {
    values.previewImages = validatePreviewImages(body.previewImages);
  } else if (!partial) {
    values.previewImages = [];
  }

  if (has("regularPrice") || !partial) {
    const price = validatePriceNumber(body.regularPrice, "regularPrice");
    if (price <= 0) throw httpError(400, "regularPrice must be greater than 0");
    values.regularPrice = price;
  }

  if (has("discountPrice")) {
    if (body.discountPrice == null) {
      values.discountPrice = null;
    } else {
      const discount = validatePriceNumber(body.discountPrice, "discountPrice");
      if (discount < 0) throw httpError(400, "discountPrice must be at least 0");
      values.discountPrice = discount;
    }
  } else if (!partial) {
    values.discountPrice = null;
  }

  if (has("tags")) {
    values.tags = validateTags(body.tags);
  } else if (!partial) {
    values.tags = [];
  }

  if (has("software")) {
    values.software = validateTextField(body.software, "software", { required: false, max: 100 });
  } else if (!partial) {
    values.software = "";
  }

  if (has("fileType")) {
    if (body.fileType == null) {
      values.fileType = null;
    } else {
      const fileType = validateTextField(body.fileType, "fileType", { required: false, max: 30 });
      values.fileType = fileType.toUpperCase();
    }
  } else if (!partial) {
    values.fileType = null;
  }

  if (has("fileSize")) {
    if (body.fileSize == null) {
      values.fileSize = null;
    } else if (typeof body.fileSize === "number") {
      if (!Number.isFinite(body.fileSize) || body.fileSize < 0) {
        throw httpError(400, "fileSize must be a non-negative number");
      }
      values.fileSize = body.fileSize;
    } else if (typeof body.fileSize === "string") {
      const size = body.fileSize.trim();
      if (!size || size.length > 50) {
        throw httpError(400, "fileSize must be a non-negative number or a short string");
      }
      values.fileSize = size;
    } else {
      throw httpError(400, "fileSize must be a non-negative number or a short string");
    }
  } else if (!partial) {
    values.fileSize = null;
  }

  return values;
}

function assertPriceCombination(regularPrice, discountPrice) {
  if (discountPrice != null && discountPrice >= regularPrice) {
    throw httpError(400, "discountPrice must be less than regularPrice");
  }
}

async function findActiveCategory(db, categoryId) {
  const category = await db
    .collection("categories")
    .findOne({ _id: new ObjectId(categoryId) });
  if (!category || category.isActive !== true) {
    throw httpError(400, "Invalid category");
  }
  return category;
}

async function findUserName(db, userId) {
  let user = await db.collection("user").findOne({ _id: userId });
  if (!user && isValidObjectId(userId)) {
    user = await db.collection("user").findOne({ _id: new ObjectId(userId) });
  }
  return typeof user?.name === "string" ? user.name.trim() : "";
}

async function buildUniqueSlug(db, baseSlug, excludeId) {
  let candidate = baseSlug;
  let suffix = 2;
  for (;;) {
    const existing = await db
      .collection(PRODUCTS_COLLECTION)
      .findOne({ slug: candidate }, { projection: { _id: 1 } });
    if (!existing || String(existing._id) === String(excludeId)) {
      return candidate;
    }
    candidate = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
}

async function loadProductOrThrow(db, id) {
  if (!isValidObjectId(id)) {
    throw httpError(400, "Invalid product id");
  }
  const doc = await db
    .collection(PRODUCTS_COLLECTION)
    .findOne({ _id: new ObjectId(id) });
  if (!doc) {
    throw httpError(404, "Product not found");
  }
  return doc;
}

// ---------- Seller operations ----------

export async function createProduct(sellerId, payload) {
  const db = getDB();
  const values = validateProductInput(payload, { partial: false });
  assertPriceCombination(values.regularPrice, values.discountPrice);

  const category = await findActiveCategory(db, values.categoryId);
  const sellerName = await findUserName(db, sellerId);
  const slug = await buildUniqueSlug(db, buildSlug(values.name));
  const now = new Date();

  const doc = {
    ...values,
    slug,
    sellerId: new ObjectId(sellerId),
    sellerName,
    categoryId: new ObjectId(values.categoryId),
    categoryName: category.name,
    finalPrice: values.discountPrice ?? values.regularPrice,
    averageRating: 0,
    reviewCount: 0,
    totalSales: 0,
    status: "pending",
    rejectionReason: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  const { insertedId } = await db.collection(PRODUCTS_COLLECTION).insertOne(doc);
  return { ...doc, _id: insertedId };
}

export async function listSellerProducts(sellerId, { status } = {}) {
  const db = getDB();
  if (status !== undefined && !PRODUCT_STATUSES.includes(status)) {
    throw httpError(400, "Invalid status filter");
  }
  const filter = { sellerId: new ObjectId(sellerId) };
  if (status) filter.status = status;
  return db
    .collection(PRODUCTS_COLLECTION)
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .toArray();
}

export async function getProductById(id) {
  const db = getDB();
  return loadProductOrThrow(db, id);
}

// Owner resolver for the ownership middleware: returns the seller id
// as a string, or null when the product does not exist. Invalid ids
// raise a 400 that the error handler converts into a response.
export async function getProductOwnerId(id) {
  const db = getDB();
  if (!isValidObjectId(id)) {
    throw httpError(400, "Invalid product id");
  }
  const doc = await db
    .collection(PRODUCTS_COLLECTION)
    .findOne({ _id: new ObjectId(id) }, { projection: { sellerId: 1 } });
  return doc ? String(doc.sellerId) : null;
}

export async function updateProduct(id, payload) {
  const db = getDB();
  const doc = await loadProductOrThrow(db, id);
  const values = validateProductInput(payload, { partial: true });
  const provided = EDITABLE_FIELDS.filter((f) =>
    Object.prototype.hasOwnProperty.call(values, f)
  );
  if (provided.length === 0) {
    throw httpError(400, "No valid fields provided for update");
  }

  const set = { ...values };

  if (values.categoryId) {
    const category = await findActiveCategory(db, values.categoryId);
    set.categoryId = new ObjectId(values.categoryId);
    set.categoryName = category.name;
  }

  const regularPrice = values.regularPrice ?? doc.regularPrice;
  const discountPrice =
    "discountPrice" in values ? values.discountPrice : doc.discountPrice;
  assertPriceCombination(regularPrice, discountPrice);
  set.finalPrice = discountPrice ?? regularPrice;

  if (values.name && values.name !== doc.name) {
    set.slug = await buildUniqueSlug(db, buildSlug(values.name), doc._id);
  }

  // Any product-information change requires re-review.
  set.status = "pending";
  set.rejectionReason = null;
  set.archivedAt = null;
  set.updatedAt = new Date();

  await db
    .collection(PRODUCTS_COLLECTION)
    .updateOne({ _id: doc._id }, { $set: set });
  return db
    .collection(PRODUCTS_COLLECTION)
    .findOne({ _id: doc._id });
}

// Archive is the safe delete strategy for both seller and admin
// deletes: the record is retained (audit/history) but can never be
// returned by public endpoints.
export async function archiveProduct(id) {
  const db = getDB();
  const doc = await loadProductOrThrow(db, id);
  if (doc.status === "archived") return doc;

  await db.collection(PRODUCTS_COLLECTION).updateOne(
    { _id: doc._id },
    {
      $set: {
        status: "archived",
        archivedAt: new Date(),
        updatedAt: new Date(),
      },
    }
  );
  return db.collection(PRODUCTS_COLLECTION).findOne({ _id: doc._id });
}

// ---------- Admin operations ----------

export async function listAdminProducts({ status } = {}) {
  const db = getDB();
  if (status !== undefined && !PRODUCT_STATUSES.includes(status)) {
    throw httpError(400, "Invalid status filter");
  }
  const filter = status ? { status } : {};
  return db
    .collection(PRODUCTS_COLLECTION)
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .toArray();
}

const REVIEWABLE_STATUSES = ["pending", "resubmitted"];

export async function approveProduct(id) {
  const db = getDB();
  const doc = await loadProductOrThrow(db, id);
  if (!REVIEWABLE_STATUSES.includes(doc.status)) {
    throw httpError(409, "Only pending products can be approved");
  }
  if (!doc.digitalFile?.fileId) {
    throw httpError(
      409,
      "A digital file must be uploaded before this product can be approved"
    );
  }
  await db.collection(PRODUCTS_COLLECTION).updateOne(
    { _id: doc._id },
    {
      $set: {
        status: "approved",
        rejectionReason: null,
        archivedAt: null,
        updatedAt: new Date(),
      },
    }
  );
  return db.collection(PRODUCTS_COLLECTION).findOne({ _id: doc._id });
}

export async function rejectProduct(id, reason) {
  if (typeof reason !== "string" || !reason.trim()) {
    throw httpError(400, "A rejection reason is required");
  }
  const trimmedReason = reason.trim();
  if (trimmedReason.length > 1000) {
    throw httpError(400, "Rejection reason must be at most 1000 characters");
  }

  const db = getDB();
  const doc = await loadProductOrThrow(db, id);
  if (!REVIEWABLE_STATUSES.includes(doc.status)) {
    throw httpError(409, "Only pending products can be rejected");
  }
  await db.collection(PRODUCTS_COLLECTION).updateOne(
    { _id: doc._id },
    {
      $set: {
        status: "rejected",
        rejectionReason: trimmedReason,
        updatedAt: new Date(),
      },
    }
  );
  return db.collection(PRODUCTS_COLLECTION).findOne({ _id: doc._id });
}

// ---------- Public operations ----------

const PUBLIC_SORTS = {
  "price-low-to-high": { finalPrice: 1, _id: 1 },
  "price-high-to-low": { finalPrice: -1, _id: -1 },
  "recently-added": { createdAt: -1, _id: -1 },
  "best-selling": { totalSales: -1, averageRating: -1, _id: -1 },
};

export function getPublicSort(sortKey) {
  return PUBLIC_SORTS[sortKey] || PUBLIC_SORTS["recently-added"];
}

/**
 * Ids (in the form stored on products) of blocked accounts. Public
 * product surfaces must stop exposing a blocked seller's products
 * entirely: blocking removes platform access, so their catalogue
 * leaves the public marketplace too. Ordinary query, no aggregation.
 */
async function getBlockedSellerIds(db) {
  const docs = await db
    .collection(USER_COLLECTION)
    .find({ status: "blocked" }, { projection: { _id: 1 } })
    .toArray();
  return docs.map((doc) => {
    if (doc._id instanceof ObjectId) return doc._id;
    const asString = String(doc._id);
    return isValidObjectId(asString) ? new ObjectId(asString) : doc._id;
  });
}

function excludeBlockedSellers(filter, blockedIds) {
  if (blockedIds.length === 0) return filter;
  return { ...filter, sellerId: { $nin: blockedIds } };
}

export async function isSellerBlocked(sellerId) {
  const db = getDB();
  const doc = await db
    .collection(USER_COLLECTION)
    .findOne(
      { _id: sellerId },
      { projection: { _id: 1, status: 1 } }
    );
  return doc?.status === "blocked";
}

export async function listPublicProducts(
  {
    search,
    categoryId,
    minPrice,
    maxPrice,
    minRating,
    fileType,
    sortKey,
  } = {},
  { page = 1, pageSize = 12 } = {}
) {
  const db = getDB();
  let filter = { status: "approved" };

  if (search) {
    const pattern = new RegExp(escapeRegExp(search), "i");
    filter.$or = [
      { name: pattern },
      { description: pattern },
      { tags: pattern },
      { software: pattern },
      { sellerName: pattern },
    ];
  }
  if (categoryId) {
    filter.categoryId = new ObjectId(categoryId);
  }
  if (minPrice !== undefined || maxPrice !== undefined) {
    filter.finalPrice = {};
    if (minPrice !== undefined) filter.finalPrice.$gte = minPrice;
    if (maxPrice !== undefined) filter.finalPrice.$lte = maxPrice;
  }
  if (minRating !== undefined) {
    filter.averageRating = { $gte: minRating };
  }
  if (fileType) {
    filter.fileType = fileType;
  }

  filter = excludeBlockedSellers(filter, await getBlockedSellerIds(db));

  // Filters first, then the matching count, then the existing sort,
  // then the requested page window.
  const collection = db.collection(PRODUCTS_COLLECTION);
  const totalCount = await collection.countDocuments(filter);
  const { skip, limit } = paginationWindow(page, pageSize);
  const docs = await collection
    .find(filter)
    .sort(getPublicSort(sortKey))
    .skip(skip)
    .limit(limit)
    .toArray();

  return { items: docs, pagination: buildPagination(totalCount, page, pageSize) };
}

export async function listFeaturedProducts() {
  const db = getDB();
  const filter = excludeBlockedSellers(
    { status: "approved" },
    await getBlockedSellerIds(db)
  );
  return db
    .collection(PRODUCTS_COLLECTION)
    .find(filter)
    .sort({ averageRating: -1, totalSales: -1, createdAt: -1, _id: -1 })
    .limit(6)
    .toArray();
}

export async function listTrendingProducts() {
  const db = getDB();
  const filter = excludeBlockedSellers(
    { status: "approved" },
    await getBlockedSellerIds(db)
  );
  return db
    .collection(PRODUCTS_COLLECTION)
    .find(filter)
    .sort({ totalSales: -1, averageRating: -1, createdAt: -1, _id: -1 })
    .toArray();
}

export async function getPublicProductById(id) {
  const db = getDB();
  if (!isValidObjectId(id)) {
    throw httpError(400, "Invalid product id");
  }
  const doc = await db
    .collection(PRODUCTS_COLLECTION)
    .findOne({ _id: new ObjectId(id) });
  if (!doc || doc.status !== "approved") {
    throw httpError(404, "Product not found");
  }
  if (await isSellerBlocked(doc.sellerId)) {
    throw httpError(404, "Product not found");
  }
  return doc;
}

// ---------- Serializers ----------

function baseFields(doc) {
  return {
    id: String(doc._id),
    name: doc.name,
    slug: doc.slug,
    shortDescription: doc.shortDescription,
    description: doc.description,
    categoryId: String(doc.categoryId),
    categoryName: doc.categoryName,
    thumbnail: doc.thumbnail,
    previewImages: doc.previewImages ?? [],
    regularPrice: doc.regularPrice,
    discountPrice: doc.discountPrice ?? null,
    finalPrice: doc.finalPrice,
    tags: doc.tags ?? [],
    software: doc.software ?? "",
    fileType: doc.fileType ?? null,
    fileSize: doc.fileSize ?? null,
    hasDigitalFile: Boolean(doc.digitalFile?.fileId),
    averageRating: doc.averageRating ?? 0,
    reviewCount: doc.reviewCount ?? 0,
    totalSales: doc.totalSales ?? 0,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// Owner/Admin view: includes seller identity and review outcome.
// The GridFS fileId is deliberately never serialized — owners and
// admins see only the safe digital-file summary.
export function serializeProduct(doc) {
  return {
    ...baseFields(doc),
    sellerId: String(doc.sellerId),
    sellerName: doc.sellerName,
    status: doc.status,
    rejectionReason: doc.rejectionReason ?? null,
    digitalFile: doc.digitalFile?.fileId
      ? {
          originalName: doc.digitalFile.originalName ?? null,
          mimeType: doc.digitalFile.mimeType ?? null,
          sizeBytes: doc.digitalFile.sizeBytes ?? null,
          uploadedAt: doc.digitalFile.uploadedAt ?? null,
        }
      : null,
  };
}

// Public view: no rejection reason or internal fields. sellerId is
// the minimum safe public identity needed to link to the seller's
// public profile — it is already public on approved listings via
// the seller profile endpoint allowlist.
export function serializePublicProduct(doc) {
  return {
    ...baseFields(doc),
    sellerId: String(doc.sellerId),
    sellerName: doc.sellerName,
  };
}

/**
 * One-off reconciliation for `totalSales` (explicitly invoked via
 * `npm run reconcile:sales`, never on server startup): recomputes
 * every product's totalSales exclusively from existing `paid` order
 * snapshots — one sale per purchased item — using ordinary queries
 * (no aggregation pipeline, matching project convention). Archived
 * products still count when their document exists; snapshot items
 * whose product no longer exists are skipped. Orders and payment
 * records are never modified, and statuses are never changed.
 * Idempotent: a second run recomputes the same values.
 */
export async function reconcileProductTotalSales() {
  const db = getDB();

  const counts = new Map();
  const paidOrders = db
    .collection(ORDERS_COLLECTION_NAME)
    .find({ status: "paid" });
  for await (const order of paidOrders) {
    for (const item of order.items || []) {
      if (!item?.productId) continue;
      const quantity =
        Number.isInteger(item.quantity) && item.quantity > 0
          ? item.quantity
          : 1;
      const key = String(item.productId);
      counts.set(key, (counts.get(key) || 0) + quantity);
    }
  }

  const now = new Date();
  let checked = 0;
  let updated = 0;
  const products = db.collection(PRODUCTS_COLLECTION).find({});
  for await (const product of products) {
    checked += 1;
    const expected = counts.get(String(product._id)) || 0;
    if ((product.totalSales ?? 0) !== expected) {
      await db.collection(PRODUCTS_COLLECTION).updateOne(
        { _id: product._id },
        { $set: { totalSales: expected, updatedAt: now } }
      );
      updated += 1;
    }
  }

  return { paidOrdersWithItems: counts.size, productsChecked: checked, productsUpdated: updated };
}
