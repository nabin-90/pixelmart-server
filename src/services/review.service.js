import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import { ORDERS_COLLECTION } from "./checkout.service.js";
import {
  PRODUCTS_COLLECTION,
  getPublicProductById,
  isValidObjectId,
} from "./product.service.js";
import { findUserDocById } from "./user.service.js";
import { runGuardedMutation } from "./user-management.service.js";

// Verified product reviews. Eligibility is derived exclusively from
// the buyer's own paid order snapshots (never client-supplied ids
// or statuses): the product must appear in a paid order belonging
// to the caller, the caller must not be the product's seller, and
// at most one active review may exist per buyer/product (partial
// unique index + in-transaction check). Every mutation recomputes
// the product's averageRating/reviewCount in the same transaction.

export const REVIEWS_COLLECTION = "reviews";

const COMMENT_MAX_LENGTH = 1000;
const REMOVAL_REASON_MAX_LENGTH = 1000;
const FEATURED_LIMIT = 4;
const FEATURED_SCAN_LIMIT = 50;

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function toIsoString(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// ---------- Indexes ----------

let indexPromise = null;

async function ensureIndexes() {
  if (!indexPromise) {
    const collection = getDB().collection(REVIEWS_COLLECTION);
    indexPromise = Promise.all([
      collection.createIndex(
        { buyerId: 1, productId: 1 },
        {
          unique: true,
          name: "reviews_buyer_product_active_uidx",
          partialFilterExpression: { isRemoved: false },
        }
      ),
      collection.createIndex(
        { productId: 1, createdAt: -1 },
        { name: "reviews_product_created_idx" }
      ),
      collection.createIndex(
        { sellerId: 1, createdAt: -1 },
        { name: "reviews_seller_created_idx" }
      ),
      collection.createIndex(
        { isRemoved: 1, createdAt: -1 },
        { name: "reviews_removed_created_idx" }
      ),
    ]).catch((err) => {
      indexPromise = null;
      throw err;
    });
  }
  return indexPromise;
}

export { ensureIndexes };

// ---------- Validation ----------

function assertPlainObject(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Request body must be a JSON object");
  }
  return body;
}

function assertOnlyFields(body, allowedFields, message) {
  const extra = Object.keys(body).filter((key) => !allowedFields.includes(key));
  if (extra.length > 0) {
    throw httpError(400, message);
  }
}

function validateRating(value) {
  if (value === undefined || value === null) {
    throw httpError(400, "rating is required");
  }
  if (!Number.isInteger(value) || value < 1 || value > 5) {
    throw httpError(400, "rating must be an integer between 1 and 5");
  }
  return value;
}

function validateComment(value) {
  if (value === undefined || value === null) {
    throw httpError(400, "comment is required");
  }
  if (typeof value !== "string") {
    throw httpError(400, "comment must be a string");
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    throw httpError(400, "comment is required");
  }
  if (trimmed.length > COMMENT_MAX_LENGTH) {
    throw httpError(
      400,
      `comment must be at most ${COMMENT_MAX_LENGTH} characters`
    );
  }
  return trimmed;
}

function resolveObjectId(raw, message) {
  if (!isValidObjectId(raw)) {
    throw httpError(400, message);
  }
  return new ObjectId(raw);
}

function parseOptionalRatingFilter(raw) {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 5) {
    throw httpError(400, "rating must be an integer between 1 and 5");
  }
  return value;
}

// ---------- Aggregates ----------

async function recomputeProductRating(productObjectId, options = {}) {
  const db = getDB();
  const active = await db
    .collection(REVIEWS_COLLECTION)
    .find({ productId: productObjectId, isRemoved: false }, options)
    .toArray();
  const reviewCount = active.length;
  const averageRating =
    reviewCount === 0
      ? 0
      : Math.round(
          (active.reduce((sum, r) => sum + r.rating, 0) / reviewCount) * 10
        ) / 10;
  await db.collection(PRODUCTS_COLLECTION).updateOne(
    { _id: productObjectId },
    { $set: { averageRating, reviewCount, updatedAt: new Date() } },
    options
  );
  return { averageRating, reviewCount };
}

// ---------- Serializers (allowlists only) ----------

function serializeReviewer(doc) {
  if (!doc) return null;
  return {
    name: doc.name ?? null,
    image: doc.image ?? null,
  };
}

function serializeProductSummary(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    name: doc.name ?? null,
    thumbnail: doc.thumbnail ?? null,
    sellerName: doc.sellerName ?? null,
    categoryName: doc.categoryName ?? null,
  };
}

export function serializePublicReview(doc, reviewerDoc) {
  return {
    id: String(doc._id),
    rating: doc.rating,
    comment: doc.comment,
    createdAt: toIsoString(doc.createdAt),
    reviewer: serializeReviewer(reviewerDoc),
  };
}

async function serializeWithJoins(doc, options = {}, { admin = false } = {}) {
  const db = getDB();
  const [reviewer, product] = await Promise.all([
    findUserDocById(doc.buyerId, options),
    db
      .collection(PRODUCTS_COLLECTION)
      .findOne({ _id: doc.productId }, options),
  ]);

  const base = {
    id: String(doc._id),
    rating: doc.rating,
    comment: doc.comment,
    createdAt: toIsoString(doc.createdAt),
    updatedAt: toIsoString(doc.updatedAt),
    reviewer: serializeReviewer(reviewer),
    product: serializeProductSummary(product),
  };

  if (!admin) return base;

  return {
    ...base,
    buyerId: String(doc.buyerId),
    sellerId: String(doc.sellerId),
    orderId: doc.orderId ? String(doc.orderId) : null,
    isRemoved: Boolean(doc.isRemoved),
    removedBy: doc.removedBy ? String(doc.removedBy) : null,
    removedReason: doc.removedReason ?? null,
    removedAt: toIsoString(doc.removedAt),
    reviewer: reviewer
      ? { ...serializeReviewer(reviewer), id: String(reviewer._id), email: reviewer.email ?? null }
      : null,
  };
}

function serializeOwnReview(doc, productDoc) {
  return {
    id: String(doc._id),
    rating: doc.rating,
    comment: doc.comment,
    createdAt: toIsoString(doc.createdAt),
    updatedAt: toIsoString(doc.updatedAt),
    product: serializeProductSummary(productDoc),
  };
}

// ---------- Buyer actions ----------

export async function createReview(actorId, body) {
  const parsed = assertPlainObject(body);
  assertOnlyFields(
    parsed,
    ["productId", "rating", "comment"],
    "Only productId, rating and comment may be provided"
  );
  const productObjectId = resolveObjectId(parsed.productId, "Invalid product id");
  const rating = validateRating(parsed.rating);
  const comment = validateComment(parsed.comment);
  const buyerObjectId = new ObjectId(actorId);

  await ensureIndexes();

  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const db = getDB();

    const product = await db
      .collection(PRODUCTS_COLLECTION)
      .findOne({ _id: productObjectId }, options);
    if (!product) {
      throw httpError(404, "Product not found");
    }
    if (String(product.sellerId) === String(buyerObjectId)) {
      throw httpError(403, "You cannot review your own product");
    }

    const order = await db.collection(ORDERS_COLLECTION).findOne(
      {
        buyerId: buyerObjectId,
        status: "paid",
        "items.productId": productObjectId,
      },
      options
    );
    if (!order) {
      throw httpError(403, "You can only review products you have purchased");
    }
    const snapshotItem = order.items.find(
      (item) => String(item.productId) === String(productObjectId)
    );

    const existingActive = await db
      .collection(REVIEWS_COLLECTION)
      .findOne(
        { buyerId: buyerObjectId, productId: productObjectId, isRemoved: false },
        options
      );
    if (existingActive) {
      throw httpError(409, "You have already reviewed this product");
    }

    const now = new Date();
    const doc = {
      buyerId: buyerObjectId,
      productId: productObjectId,
      sellerId: snapshotItem.sellerId,
      orderId: order._id,
      rating,
      comment,
      isRemoved: false,
      removedBy: null,
      removedReason: null,
      removedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    let inserted;
    try {
      const result = await db
        .collection(REVIEWS_COLLECTION)
        .insertOne(doc, options);
      inserted = { ...doc, _id: result.insertedId };
    } catch (err) {
      if (err && (err.code === 11000 || err.codeName === "DuplicateKey")) {
        throw httpError(409, "You have already reviewed this product");
      }
      throw err;
    }

    await recomputeProductRating(productObjectId, options);
    return serializeOwnReview(inserted, product);
  });
}

export async function listMyReviews(actorId) {
  await ensureIndexes();
  const db = getDB();
  const docs = await db
    .collection(REVIEWS_COLLECTION)
    .find({ buyerId: new ObjectId(actorId), isRemoved: false })
    .sort({ createdAt: -1, _id: -1 })
    .toArray();

  const results = [];
  for (const doc of docs) {
    const product = await db
      .collection(PRODUCTS_COLLECTION)
      .findOne({ _id: doc.productId });
    results.push(serializeOwnReview(doc, product));
  }
  return results;
}

async function loadOwnActiveReviewOr404(reviewObjectId, buyerObjectId, options) {
  const doc = await getDB()
    .collection(REVIEWS_COLLECTION)
    .findOne(
      { _id: reviewObjectId, buyerId: buyerObjectId, isRemoved: false },
      options
    );
  if (!doc) {
    throw httpError(404, "Review not found");
  }
  return doc;
}

export async function updateMyReview(actorId, id, body) {
  const reviewObjectId = resolveObjectId(id, "Invalid review id");
  const parsed = assertPlainObject(body);
  assertOnlyFields(
    parsed,
    ["rating", "comment"],
    "Only rating and comment may be updated"
  );
  const hasRating = Object.prototype.hasOwnProperty.call(parsed, "rating");
  const hasComment = Object.prototype.hasOwnProperty.call(parsed, "comment");
  if (!hasRating && !hasComment) {
    throw httpError(400, "At least one field must be provided");
  }
  const setFields = { updatedAt: new Date() };
  if (hasRating) setFields.rating = validateRating(parsed.rating);
  if (hasComment) setFields.comment = validateComment(parsed.comment);

  const buyerObjectId = new ObjectId(actorId);

  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const db = getDB();
    const review = await loadOwnActiveReviewOr404(
      reviewObjectId,
      buyerObjectId,
      options
    );

    const updated = await db
      .collection(REVIEWS_COLLECTION)
      .findOneAndUpdate(
        { _id: review._id },
        { $set: setFields },
        { ...options, returnDocument: "after" }
      );
    const updatedDoc =
      updated && typeof updated === "object" && "value" in updated
        ? updated.value
        : updated;

    await recomputeProductRating(review.productId, options);

    const product = await db
      .collection(PRODUCTS_COLLECTION)
      .findOne({ _id: review.productId }, options);
    return serializeOwnReview(updatedDoc || review, product);
  });
}

export async function deleteMyReview(actorId, id) {
  const reviewObjectId = resolveObjectId(id, "Invalid review id");
  const buyerObjectId = new ObjectId(actorId);

  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const db = getDB();
    const review = await loadOwnActiveReviewOr404(
      reviewObjectId,
      buyerObjectId,
      options
    );

    await db
      .collection(REVIEWS_COLLECTION)
      .deleteOne({ _id: review._id }, options);
    await recomputeProductRating(review.productId, options);

    return { id: String(review._id), deleted: true };
  });
}

// ---------- Public reads ----------

export async function listProductReviews(productId) {
  const product = await getPublicProductById(productId);
  await ensureIndexes();
  const db = getDB();
  const docs = await db
    .collection(REVIEWS_COLLECTION)
    .find({ productId: product._id, isRemoved: false })
    .sort({ createdAt: -1, _id: -1 })
    .toArray();

  const results = [];
  for (const doc of docs) {
    const reviewer = await findUserDocById(doc.buyerId);
    results.push(serializePublicReview(doc, reviewer));
  }
  return results;
}

export async function listFeaturedReviews() {
  await ensureIndexes();
  const db = getDB();
  const candidates = await db
    .collection(REVIEWS_COLLECTION)
    .find({ isRemoved: false })
    .sort({ createdAt: -1, _id: -1 })
    .limit(FEATURED_SCAN_LIMIT)
    .toArray();

  const results = [];
  for (const doc of candidates) {
    if (results.length >= FEATURED_LIMIT) break;
    let product;
    try {
      product = await getPublicProductById(String(doc.productId));
    } catch {
      continue;
    }
    const reviewer = await findUserDocById(doc.buyerId);
    results.push({
      ...serializePublicReview(doc, reviewer),
      product: serializeProductSummary(product),
    });
  }
  return results;
}

// ---------- Seller reads (read-only) ----------

export async function listSellerReviews(actorId, { productId, rating } = {}) {
  await ensureIndexes();
  const filter = {
    sellerId: new ObjectId(actorId),
    isRemoved: false,
  };
  if (productId !== undefined) {
    filter.productId = resolveObjectId(productId, "Invalid product id");
  }
  const parsedRating = parseOptionalRatingFilter(rating);
  if (parsedRating !== undefined) filter.rating = parsedRating;

  const db = getDB();
  const docs = await db
    .collection(REVIEWS_COLLECTION)
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .toArray();

  const results = [];
  for (const doc of docs) {
    results.push(await serializeWithJoins(doc));
  }
  return results;
}

// ---------- Admin moderation ----------

export async function listAdminReviews({ productId, rating, removed } = {}) {
  await ensureIndexes();
  const filter = {};
  if (productId !== undefined) {
    filter.productId = resolveObjectId(productId, "Invalid product id");
  }
  const parsedRating = parseOptionalRatingFilter(rating);
  if (parsedRating !== undefined) filter.rating = parsedRating;
  if (removed !== undefined) {
    if (removed === "true") filter.isRemoved = true;
    else if (removed === "false") filter.isRemoved = false;
    else throw httpError(400, "removed must be true or false");
  }

  const db = getDB();
  const docs = await db
    .collection(REVIEWS_COLLECTION)
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .toArray();

  const results = [];
  for (const doc of docs) {
    results.push(await serializeWithJoins(doc, {}, { admin: true }));
  }
  return results;
}

export async function removeReview(actorId, id, body) {
  const reviewObjectId = resolveObjectId(id, "Invalid review id");
  const parsed = assertPlainObject(body);
  assertOnlyFields(parsed, ["reason"], "Only reason may be provided when removing");
  const { reason } = parsed;
  if (typeof reason !== "string" || !reason.trim()) {
    throw httpError(400, "A removal reason is required");
  }
  const removedReason = reason.trim();
  if (removedReason.length > REMOVAL_REASON_MAX_LENGTH) {
    throw httpError(
      400,
      `Removal reason must be at most ${REMOVAL_REASON_MAX_LENGTH} characters`
    );
  }

  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const db = getDB();

    const review = await db
      .collection(REVIEWS_COLLECTION)
      .findOne({ _id: reviewObjectId }, options);
    if (!review) {
      throw httpError(404, "Review not found");
    }
    if (review.isRemoved) {
      throw httpError(409, "This review has already been removed");
    }

    const now = new Date();
    const updated = await db
      .collection(REVIEWS_COLLECTION)
      .findOneAndUpdate(
        { _id: review._id, isRemoved: false },
        {
          $set: {
            isRemoved: true,
            removedBy: new ObjectId(actorId),
            removedReason,
            removedAt: now,
            updatedAt: now,
          },
        },
        { ...options, returnDocument: "after" }
      );
    const updatedDoc =
      updated && typeof updated === "object" && "value" in updated
        ? updated.value
        : updated;
    if (!updatedDoc) {
      throw httpError(409, "This review has already been removed");
    }

    await recomputeProductRating(review.productId, options);
    return serializeWithJoins(updatedDoc, options, { admin: true });
  });
}
