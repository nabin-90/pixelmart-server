import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import {
  PRODUCTS_COLLECTION,
  isValidObjectId,
  serializePublicProduct,
} from "./product.service.js";
import { findUserDocById } from "./user.service.js";
import { runGuardedMutation } from "./user-management.service.js";

// Buyer carts: one document per buyer in the `carts` collection.
// Items store only product references — never prices. Every read
// and mutation re-resolves products against the exact public
// availability rule (approved product whose seller is not blocked)
// and recomputes prices from the server-owned product record, so
// client-supplied prices/seller ids are never trusted.

export const CARTS_COLLECTION = "carts";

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

// ---------- Index ----------

// Idempotent unique index: exactly one cart document per buyer.
let indexPromise = null;

async function ensureIndexes() {
  if (!indexPromise) {
    indexPromise = getDB()
      .collection(CARTS_COLLECTION)
      .createIndex(
        { buyerId: 1 },
        { unique: true, name: "carts_buyer_uidx" }
      )
      .catch((err) => {
        indexPromise = null;
        throw err;
      });
  }
  return indexPromise;
}

export { ensureIndexes };

// ---------- Resolution & serialization ----------

async function resolveCartItem(item, options = {}) {
  const db = getDB();
  const product = await db
    .collection(PRODUCTS_COLLECTION)
    .findOne({ _id: item.productId }, options);

  let available = false;
  if (product && product.status === "approved") {
    const seller = await findUserDocById(product.sellerId, options);
    available = Boolean(seller) && seller.status !== "blocked";
  }

  return {
    productId: String(item.productId),
    addedAt: toIsoString(item.addedAt),
    available,
    product: available ? serializePublicProduct(product) : null,
  };
}

async function resolveCart(buyerObjectId, options = {}) {
  const db = getDB();
  const cart = await db
    .collection(CARTS_COLLECTION)
    .findOne({ buyerId: buyerObjectId }, options);

  const storedItems = cart?.items || [];
  const items = [];
  let totalCents = 0;
  let availableItemCount = 0;
  for (const item of storedItems) {
    const resolved = await resolveCartItem(item, options);
    items.push(resolved);
    if (resolved.available) {
      availableItemCount += 1;
      totalCents += Math.round(resolved.product.finalPrice * 100);
    }
  }

  return {
    buyerId: String(buyerObjectId),
    items,
    totalAmount: totalCents / 100,
    itemCount: items.length,
    availableItemCount,
    updatedAt: cart ? toIsoString(cart.updatedAt) : null,
  };
}

// ---------- Validation ----------

function resolveProductObjectId(rawProductId) {
  if (!isValidObjectId(rawProductId)) {
    throw httpError(400, "Invalid product id");
  }
  return new ObjectId(rawProductId);
}

/**
 * Non-throwing availability probe shared with checkout: returns the
 * product document only when it exists, is approved, and its seller
 * exists and is not blocked — the exact public availability rule.
 */
export async function findAvailableProduct(productObjectId, options = {}) {
  const db = getDB();
  const product = await db
    .collection(PRODUCTS_COLLECTION)
    .findOne({ _id: productObjectId }, options);
  if (!product || product.status !== "approved") return null;
  const seller = await findUserDocById(product.sellerId, options);
  if (!seller || seller.status === "blocked") return null;
  return product;
}

async function resolveAvailableProduct(productObjectId, options = {}) {
  const db = getDB();
  const product = await db
    .collection(PRODUCTS_COLLECTION)
    .findOne({ _id: productObjectId }, options);
  if (!product) {
    throw httpError(404, "Product not found");
  }
  if (product.status !== "approved") {
    throw httpError(409, "Product is not available");
  }
  const seller = await findUserDocById(product.sellerId, options);
  if (!seller || seller.status === "blocked") {
    throw httpError(409, "Product is not available");
  }
  return product;
}

// ---------- Actions ----------

export async function getCart(actorId) {
  await ensureIndexes();
  return resolveCart(new ObjectId(actorId));
}

export async function addCartItem(actorId, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Request body must be a JSON object");
  }
  const extra = Object.keys(body).filter((key) => key !== "productId");
  if (extra.length > 0) {
    throw httpError(400, "Only productId may be provided");
  }
  const productObjectId = resolveProductObjectId(body.productId);
  const buyerObjectId = new ObjectId(actorId);

  await ensureIndexes();

  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const db = getDB();

    await resolveAvailableProduct(productObjectId, options);

    const cart = await db
      .collection(CARTS_COLLECTION)
      .findOne({ buyerId: buyerObjectId }, options);
    if (
      cart?.items?.some(
        (item) => String(item.productId) === String(productObjectId)
      )
    ) {
      throw httpError(409, "Product is already in your cart");
    }

    const now = new Date();
    await db.collection(CARTS_COLLECTION).updateOne(
      { buyerId: buyerObjectId },
      {
        $setOnInsert: { buyerId: buyerObjectId, createdAt: now },
        $push: { items: { productId: productObjectId, addedAt: now } },
        $set: { updatedAt: now },
      },
      { ...options, upsert: true }
    );

    return resolveCart(buyerObjectId, options);
  });
}

export async function removeCartItem(actorId, rawProductId) {
  const productObjectId = resolveProductObjectId(rawProductId);
  const buyerObjectId = new ObjectId(actorId);

  await ensureIndexes();

  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const db = getDB();

    const cart = await db
      .collection(CARTS_COLLECTION)
      .findOne({ buyerId: buyerObjectId }, options);
    const exists = cart?.items?.some(
      (item) => String(item.productId) === String(productObjectId)
    );
    if (!cart || !exists) {
      throw httpError(404, "Item not found in cart");
    }

    await db.collection(CARTS_COLLECTION).updateOne(
      { buyerId: buyerObjectId },
      {
        $pull: { items: { productId: productObjectId } },
        $set: { updatedAt: new Date() },
      },
      options
    );

    return resolveCart(buyerObjectId, options);
  });
}
