import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import { ORDERS_COLLECTION } from "./checkout.service.js";
import { PAYMENT_EVENTS_COLLECTION } from "./payment-webhook.service.js";
import { isValidObjectId } from "./product.service.js";
import { USER_COLLECTION } from "./user.service.js";
import { ensureStatsIndexes } from "./stats.service.js";

// Admin order/payment record views. Read-only by design: there is
// deliberately no endpoint here (or anywhere) for an admin to mark
// an order paid — only the signature-verified Stripe webhook may
// do that. Serializers are strict allowlists: no idempotency keys,
// no Stripe session ids, no secrets, no card data. The verified
// PaymentIntent id is exposed to admins only, as the transaction
// identifier; unpaid orders report a null transaction id.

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

const ORDER_STATUSES = ["paid", "pending_payment"];

// ---------- Indexes (lazy, idempotent) ----------

let indexPromise = null;

async function ensureIndexes() {
  if (!indexPromise) {
    indexPromise = getDB()
      .collection(PAYMENT_EVENTS_COLLECTION)
      .createIndex(
        { orderId: 1, processedAt: -1 },
        { name: "payment_events_order_processed_idx" }
      )
      .catch((err) => {
        indexPromise = null;
        throw err;
      });
  }
  return indexPromise;
}

// ---------- Validation ----------

function parseStatusFilter(raw) {
  if (raw === undefined) return undefined;
  if (!ORDER_STATUSES.includes(raw)) {
    throw httpError(
      400,
      "status must be one of: paid, pending_payment"
    );
  }
  return raw;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------- Serializers ----------

function serializeOrderItems(items) {
  return (items || []).map((item) => ({
    productId: String(item.productId),
    sellerId: String(item.sellerId),
    sellerName: item.sellerName ?? null,
    name: item.name ?? null,
    unitPrice: item.unitPrice,
    quantity:
      Number.isInteger(item.quantity) && item.quantity > 0
        ? item.quantity
        : 1,
    ...(item.lastDownloadedAt
      ? { lastDownloadedAt: toIsoString(item.lastDownloadedAt) }
      : {}),
  }));
}

function serializeBuyer(userDoc) {
  if (!userDoc) return null;
  return {
    id: String(userDoc._id),
    name: userDoc.name ?? null,
    email: userDoc.email ?? null,
  };
}

function serializeAdminOrderListItem(doc, buyerDoc) {
  return {
    id: String(doc._id),
    buyer: serializeBuyer(buyerDoc),
    items: serializeOrderItems(doc.items),
    totalAmount: doc.totalAmount,
    status: doc.status,
    createdAt: toIsoString(doc.createdAt),
    paidAt: toIsoString(doc.payment?.paidAt),
  };
}

function serializeAdminOrderDetail(doc, buyerDoc, events) {
  return {
    ...serializeAdminOrderListItem(doc, buyerDoc),
    // Safe transaction summary only (no session id, no secrets).
    payment: {
      provider: doc.payment?.provider ?? "stripe",
      status: doc.status,
      sessionStatus: doc.payment?.sessionStatus ?? null,
      transactionId: doc.payment?.paymentIntentId ?? null,
      paidAt: toIsoString(doc.payment?.paidAt),
      lastPaymentError: doc.payment?.lastPaymentError ?? null,
    },
    webhookEvents: (events || []).map((event) => ({
      id: event._id,
      type: event.type,
      processedAt: toIsoString(event.processedAt),
    })),
  };
}

function serializeAdminPayment(doc, buyerDoc, events) {
  const sorted = [...(events || [])].sort(
    (a, b) => new Date(b.processedAt) - new Date(a.processedAt)
  );
  const latest = sorted[0] || null;
  return {
    // Verified PaymentIntent id when available; never invented.
    transactionId: doc.payment?.paymentIntentId ?? null,
    orderId: String(doc._id),
    buyer: serializeBuyer(buyerDoc),
    gateway: doc.payment?.provider ?? "stripe",
    amount: doc.totalAmount,
    paymentStatus: doc.status,
    validationDate: toIsoString(doc.payment?.paidAt),
    sessionStatus: doc.payment?.sessionStatus ?? null,
    paidAt: toIsoString(doc.payment?.paidAt),
    lastPaymentError: doc.payment?.lastPaymentError ?? null,
    latestWebhookEvent: latest
      ? { type: latest.type, processedAt: toIsoString(latest.processedAt) }
      : null,
    webhookEventCount: sorted.length,
  };
}

// ---------- Admin orders ----------

export async function listAdminOrders({ search, status } = {}) {
  await ensureIndexes();
  await ensureStatsIndexes();
  const parsedStatus = parseStatusFilter(status);
  const db = getDB();

  const pipeline = [];
  if (parsedStatus) pipeline.push({ $match: { status: parsedStatus } });
  pipeline.push(
    {
      $lookup: {
        from: USER_COLLECTION,
        localField: "buyerId",
        foreignField: "_id",
        as: "buyer",
      },
    },
    { $unwind: { path: "$buyer", preserveNullAndEmptyArrays: true } }
  );

  if (search !== undefined && String(search).trim() !== "") {
    const term = String(search).trim();
    const or = [{ "buyer.email": { $regex: escapeRegExp(term), $options: "i" } }];
    if (isValidObjectId(term)) or.push({ _id: new ObjectId(term) });
    pipeline.push({ $match: { $or: or } });
  }

  pipeline.push({ $sort: { createdAt: -1, _id: -1 } });

  const rows = await db.collection(ORDERS_COLLECTION).aggregate(pipeline).toArray();
  return rows.map((row) => serializeAdminOrderListItem(row, row.buyer));
}

export async function getAdminOrder(id) {
  if (!isValidObjectId(id)) {
    throw httpError(400, "Invalid order id");
  }
  await ensureIndexes();
  const db = getDB();
  const orderObjectId = new ObjectId(id);

  const order = await db
    .collection(ORDERS_COLLECTION)
    .findOne({ _id: orderObjectId });
  if (!order) {
    throw httpError(404, "Order not found");
  }

  const [buyerDoc, events] = await Promise.all([
    db.collection(USER_COLLECTION).findOne({ _id: order.buyerId }),
    db
      .collection(PAYMENT_EVENTS_COLLECTION)
      .find({ orderId: orderObjectId })
      .sort({ processedAt: -1, _id: -1 })
      .limit(20)
      .toArray(),
  ]);

  return serializeAdminOrderDetail(order, buyerDoc, events);
}

// ---------- Admin payments ----------

export async function listAdminPayments({ search, status } = {}) {
  await ensureIndexes();
  await ensureStatsIndexes();
  const parsedStatus = parseStatusFilter(status);
  const db = getDB();

  const pipeline = [];
  if (parsedStatus) pipeline.push({ $match: { status: parsedStatus } });

  if (search !== undefined && String(search).trim() !== "") {
    const term = String(search).trim();
    const or = [
      {
        "payment.paymentIntentId": {
          $regex: escapeRegExp(term),
          $options: "i",
        },
      },
    ];
    if (isValidObjectId(term)) or.push({ _id: new ObjectId(term) });
    pipeline.push({ $match: { $or: or } });
  }

  pipeline.push(
    {
      $lookup: {
        from: USER_COLLECTION,
        localField: "buyerId",
        foreignField: "_id",
        as: "buyer",
      },
    },
    { $unwind: { path: "$buyer", preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: PAYMENT_EVENTS_COLLECTION,
        localField: "_id",
        foreignField: "orderId",
        as: "events",
      },
    },
    { $sort: { createdAt: -1, _id: -1 } }
  );

  const rows = await db.collection(ORDERS_COLLECTION).aggregate(pipeline).toArray();
  return rows.map((row) =>
    serializeAdminPayment(row, row.buyer, row.events || [])
  );
}
