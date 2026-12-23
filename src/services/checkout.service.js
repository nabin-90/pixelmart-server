import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import { env } from "../config/env.js";
import { CARTS_COLLECTION, findAvailableProduct } from "./cart.service.js";
import {
  PRODUCTS_COLLECTION,
  isValidObjectId,
} from "./product.service.js";
import { getStoredFile } from "./product-file.service.js";
import { getStripeClient } from "./stripe.service.js";
import {
  runGuardedMutation,
  withMutationLock,
} from "./user-management.service.js";

// Checkout & buyer orders. Checkout converts the buyer's cart into
// an order priced exclusively from current server product data
// (snapshot at purchase time), in the same transaction that clears
// the cart. Orders start as "pending_payment" — they are NEVER
// marked paid here; verified payment is a later phase. The
// {buyerId, idempotencyKey} unique index plus a replay lookup make
// retries (including concurrent duplicates) return the existing
// order instead of creating a second one.

export const ORDERS_COLLECTION = "orders";
export const ORDER_STATUSES = ["pending_payment", "paid"];

const IDEMPOTENCY_KEY_MIN_LENGTH = 8;
const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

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

// ---------- Serializers (allowlists only) ----------

export function serializeOrder(doc) {
  return {
    id: String(doc._id),
    buyerId: String(doc.buyerId),
    items: (doc.items || []).map((item) => ({
      productId: String(item.productId),
      sellerId: String(item.sellerId),
      sellerName: item.sellerName ?? null,
      name: item.name ?? null,
      unitPrice: item.unitPrice,
      regularPrice: item.regularPrice,
      discountPrice: item.discountPrice ?? null,
    })),
    totalAmount: doc.totalAmount,
    status: doc.status,
    // Safe payment summary only: provider/session state/paid time.
    // Session and payment-intent ids are internal bookkeeping and
    // are never serialized to clients.
    payment: doc.payment
      ? {
          provider: doc.payment.provider ?? "stripe",
          sessionStatus: doc.payment.sessionStatus ?? null,
          paidAt: toIsoString(doc.payment.paidAt),
          lastPaymentError: doc.payment.lastPaymentError ?? null,
        }
      : null,
    idempotencyKey: doc.idempotencyKey,
    createdAt: toIsoString(doc.createdAt),
    updatedAt: toIsoString(doc.updatedAt),
  };
}

// ---------- Index ----------

let indexPromise = null;

async function ensureIndexes() {
  if (!indexPromise) {
    const collection = getDB().collection(ORDERS_COLLECTION);
    indexPromise = Promise.all([
      collection.createIndex(
        { buyerId: 1, idempotencyKey: 1 },
        { unique: true, name: "orders_buyer_idempotency_uidx" }
      ),
      // At most one order may reference a given Stripe session.
      collection.createIndex(
        { "payment.sessionId": 1 },
        {
          unique: true,
          name: "orders_payment_session_uidx",
          partialFilterExpression: {
            "payment.sessionId": { $type: "string" },
          },
        }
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

function validateCheckoutBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Request body must be a JSON object");
  }
  const extra = Object.keys(body).filter((key) => key !== "idempotencyKey");
  if (extra.length > 0) {
    throw httpError(400, "Only idempotencyKey may be provided");
  }
  const { idempotencyKey } = body;
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw httpError(400, "idempotencyKey is required");
  }
  const trimmed = idempotencyKey.trim();
  if (
    trimmed.length < IDEMPOTENCY_KEY_MIN_LENGTH ||
    trimmed.length > IDEMPOTENCY_KEY_MAX_LENGTH
  ) {
    throw httpError(
      400,
      `idempotencyKey must be between ${IDEMPOTENCY_KEY_MIN_LENGTH} and ${IDEMPOTENCY_KEY_MAX_LENGTH} characters`
    );
  }
  return trimmed;
}

// ---------- Checkout ----------

function isDuplicateKeyError(err) {
  return err && (err.code === 11000 || err.codeName === "DuplicateKey");
}

async function findOrderByIdempotencyKey(buyerObjectId, key) {
  return getDB()
    .collection(ORDERS_COLLECTION)
    .findOne({ buyerId: buyerObjectId, idempotencyKey: key });
}

export async function checkout(actorId, body) {
  const idempotencyKey = validateCheckoutBody(body);
  const buyerObjectId = new ObjectId(actorId);

  await ensureIndexes();

  try {
    return await runGuardedMutation(async (session) => {
      const options = session ? { session } : {};
      const db = getDB();

      // Idempotent replay first: a retry after a successful checkout
      // (cart already cleared) returns the existing order.
      const existing = await db
        .collection(ORDERS_COLLECTION)
        .findOne(
          { buyerId: buyerObjectId, idempotencyKey },
          options
        );
      if (existing) {
        return { order: serializeOrder(existing), created: false };
      }

      const cart = await db
        .collection(CARTS_COLLECTION)
        .findOne({ buyerId: buyerObjectId }, options);
      if (!cart || !cart.items || cart.items.length === 0) {
        throw httpError(400, "Your cart is empty");
      }

      // Revalidate every item live and snapshot current server prices.
      const snapshotItems = [];
      let totalCents = 0;
      for (const item of cart.items) {
        const product = await findAvailableProduct(item.productId, options);
        if (!product) {
          throw httpError(
            409,
            "One or more products in your cart are no longer available"
          );
        }
        snapshotItems.push({
          productId: product._id,
          sellerId: product.sellerId,
          sellerName: product.sellerName,
          name: product.name,
          unitPrice: product.finalPrice,
          regularPrice: product.regularPrice,
          discountPrice: product.discountPrice ?? null,
        });
        totalCents += Math.round(product.finalPrice * 100);
      }

      const now = new Date();
      const orderDoc = {
        buyerId: buyerObjectId,
        items: snapshotItems,
        totalAmount: totalCents / 100,
        status: "pending_payment",
        idempotencyKey,
        createdAt: now,
        updatedAt: now,
      };

      let inserted;
      try {
        const result = await db
          .collection(ORDERS_COLLECTION)
          .insertOne(orderDoc, options);
        inserted = { ...orderDoc, _id: result.insertedId };
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          // Lost a race outside this process's mutation lock; the
          // transaction aborts, and the caller-side replay below
          // resolves the winning order.
          throw err;
        }
        throw err;
      }

      await db.collection(CARTS_COLLECTION).updateOne(
        { buyerId: buyerObjectId },
        { $set: { items: [], updatedAt: now } },
        options
      );

      return { order: serializeOrder(inserted), created: true };
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const existing = await findOrderByIdempotencyKey(
        buyerObjectId,
        idempotencyKey
      );
      if (existing) {
        return { order: serializeOrder(existing), created: false };
      }
      throw httpError(409, "Checkout already processed for this request");
    }
    throw err;
  }
}

// ---------- Buyer order reads ----------

export async function listMyOrders(actorId) {
  const db = getDB();
  const docs = await db
    .collection(ORDERS_COLLECTION)
    .find({ buyerId: new ObjectId(actorId) })
    .sort({ createdAt: -1, _id: -1 })
    .toArray();
  return docs.map(serializeOrder);
}

export async function getMyOrder(actorId, id) {
  if (!isValidObjectId(id)) {
    throw httpError(400, "Invalid order id");
  }
  const db = getDB();
  const doc = await db.collection(ORDERS_COLLECTION).findOne({
    _id: new ObjectId(id),
    buyerId: new ObjectId(actorId),
  });
  if (!doc) {
    throw httpError(404, "Order not found");
  }
  return serializeOrder(doc);
}

// ---------- Paid-order digital downloads ----------

/**
 * Resolve everything needed to stream a purchased product file.
 * Entitlement comes only from the caller's own paid order snapshot
 * — client-supplied ids are used solely as lookup keys scoped to
 * req.user.id. A product later archived (or returned to pending by
 * an edit) remains downloadable for its paid buyers; only the
 * paid order + private file existence gate access.
 */
export async function resolvePaidOrderDownload(actorId, orderId, productId) {
  if (!isValidObjectId(orderId)) {
    throw httpError(400, "Invalid order id");
  }
  if (!isValidObjectId(productId)) {
    throw httpError(400, "Invalid product id");
  }

  const db = getDB();
  const order = await db.collection(ORDERS_COLLECTION).findOne({
    _id: new ObjectId(orderId),
    buyerId: new ObjectId(actorId),
  });
  if (!order) {
    throw httpError(404, "Order not found");
  }
  if (order.status !== "paid") {
    throw httpError(403, "Order is not paid");
  }

  const item = (order.items || []).find(
    (entry) => String(entry.productId) === String(productId)
  );
  if (!item) {
    throw httpError(404, "Item not found in this order");
  }

  const product = await db
    .collection(PRODUCTS_COLLECTION)
    .findOne({ _id: new ObjectId(productId) });
  if (!product?.digitalFile?.fileId) {
    throw httpError(404, "Digital file not available for this product");
  }

  const storedFile = await getStoredFile(product.digitalFile.fileId);
  if (!storedFile) {
    throw httpError(404, "Digital file not available for this product");
  }

  return { order, item, product, digitalFile: product.digitalFile, storedFile };
}

/**
 * Records a successful paid-order download on the purchased order
 * item (`lastDownloadedAt`) for buyer "recent downloads" statistics.
 * Reuses the existing order document — no new collection and no
 * download-history analytics. Scoped to the buyer's own paid order;
 * called by the download controller after entitlement and file
 * checks pass, immediately before streaming begins.
 */
export async function markOrderItemDownloaded(actorId, orderId, productId) {
  const now = new Date();
  await getDB()
    .collection(ORDERS_COLLECTION)
    .updateOne(
      {
        _id: new ObjectId(orderId),
        buyerId: new ObjectId(actorId),
        status: "paid",
        "items.productId": new ObjectId(productId),
      },
      {
        $set: {
          "items.$.lastDownloadedAt": now,
          updatedAt: now,
        },
      }
    );
}

// ---------- Stripe Checkout Sessions ----------

/**
 * Create (or reuse) a Stripe Checkout Session for the buyer's own
 * pending_payment order, priced exclusively from the order's
 * server-side snapshots. The shared mutation lock serializes
 * concurrent creation in-process; the Stripe call itself happens
 * outside any MongoDB transaction (no transaction is held open
 * across the network call), and a per-attempt Stripe idempotency
 * key protects cross-process retries. Marks nothing paid — only a
 * verified webhook may do that (later phase).
 */
export async function createCheckoutSession(actorId, id) {
  const stripe = getStripeClient();
  if (!stripe) {
    throw httpError(503, "Payments are not configured");
  }
  if (!isValidObjectId(id)) {
    throw httpError(400, "Invalid order id");
  }

  await ensureIndexes();

  const buyerObjectId = new ObjectId(actorId);
  const orderObjectId = new ObjectId(id);
  const clientOrigin = env.clientUrls[0];

  return withMutationLock(async () => {
    const db = getDB();
    const order = await db.collection(ORDERS_COLLECTION).findOne({
      _id: orderObjectId,
      buyerId: buyerObjectId,
    });
    if (!order) {
      throw httpError(404, "Order not found");
    }

    if (order.status === "paid") {
      return { order: serializeOrder(order), url: null, paid: true };
    }

    const existingSessionId = order.payment?.sessionId;
    if (existingSessionId && order.payment?.sessionStatus === "open") {
      try {
        const existing = await stripe.checkout.sessions.retrieve(
          existingSessionId
        );
        if (existing.status === "open") {
          return {
            order: serializeOrder(order),
            url: existing.url,
            paid: false,
          };
        }
      } catch {
        // Stale/unknown session id: fall through and create a new one.
      }
    }

    const attempt = (order.payment?.attemptCount || 0) + 1;
    let session;
    try {
      session = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          success_url: `${clientOrigin}/dashboard/buyer/orders/${order._id}/success?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${clientOrigin}/dashboard/buyer/orders/${order._id}/cancel`,
          line_items: order.items.map((item) => ({
            quantity: 1,
            price_data: {
              currency: "usd",
              unit_amount: Math.round(item.unitPrice * 100),
              product_data: { name: item.name },
            },
          })),
          metadata: {
            orderId: String(order._id),
            buyerId: String(order.buyerId),
          },
          payment_intent_data: {
            metadata: {
              orderId: String(order._id),
              buyerId: String(order.buyerId),
            },
          },
        },
        {
          idempotencyKey: `order-${order._id}-session-${attempt}`,
        }
      );
    } catch {
      throw httpError(502, "Payment provider unavailable");
    }

    const now = new Date();
    await db.collection(ORDERS_COLLECTION).updateOne(
      { _id: order._id, buyerId: buyerObjectId },
      {
        $set: {
          payment: {
            provider: "stripe",
            sessionId: session.id,
            sessionStatus: session.status || "open",
            paymentIntentId: order.payment?.paymentIntentId ?? null,
            paidAt: order.payment?.paidAt ?? null,
            attemptCount: attempt,
          },
          updatedAt: now,
        },
      }
    );

    const updated = await db
      .collection(ORDERS_COLLECTION)
      .findOne({ _id: order._id, buyerId: buyerObjectId });

    return {
      order: serializeOrder(updated || order),
      url: session.url,
      paid: false,
    };
  });
}
