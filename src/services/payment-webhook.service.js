import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import { ORDERS_COLLECTION } from "./checkout.service.js";
import { PRODUCTS_COLLECTION, isValidObjectId } from "./product.service.js";
import { runGuardedMutation } from "./user-management.service.js";

// Stripe webhook processing. Events arrive only after signature
// verification in the controller (raw body + webhook secret — the
// signature is the authentication). Each event is recorded once in
// `payment_events` (event id as _id) in the SAME transaction as any
// order update, so redeliveries are acknowledged without repeating
// payment changes. Only a fully validated checkout.session.completed
// may transition an order pending_payment -> paid; paid is terminal.

export const PAYMENT_EVENTS_COLLECTION = "payment_events";

function extractOrderId(event) {
  const metadata = event?.data?.object?.metadata;
  const orderId = metadata?.orderId;
  return isValidObjectId(orderId) ? new ObjectId(orderId) : null;
}

function extractPaymentIntentId(session) {
  const intent = session?.payment_intent;
  if (typeof intent === "string") return intent || null;
  return intent?.id ?? null;
}

function sanitizedPaymentError(source) {
  const raw = source?.last_payment_error;
  if (!raw) return { code: null, message: "Payment failed" };
  return {
    code: typeof raw.code === "string" ? raw.code.slice(0, 100) : null,
    message: String(raw.message || "Payment failed").slice(0, 200),
  };
}

async function loadOrderOrNull(objectId, options) {
  if (!objectId) return null;
  return getDB()
    .collection(ORDERS_COLLECTION)
    .findOne({ _id: objectId }, options);
}

async function handleSessionCompleted(session, options) {
  const orderObjectId = extractOrderId({ data: { object: session } });
  const order = await loadOrderOrNull(orderObjectId, options);
  if (!order) return { ignored: "order not found" };
  if (order.status === "paid") return { ignored: "already paid" };

  // Stale-session guard: only the order's currently stored session
  // may complete it.
  if (!order.payment?.sessionId || order.payment.sessionId !== session.id) {
    return { ignored: "stale session" };
  }
  if (session.mode !== "payment") return { ignored: "mode mismatch" };
  if (session.currency !== "usd") return { ignored: "currency mismatch" };
  if (session.amount_total !== Math.round(order.totalAmount * 100)) {
    return { ignored: "amount mismatch" };
  }
  if (session.metadata?.buyerId !== String(order.buyerId)) {
    return { ignored: "buyer mismatch" };
  }

  if (session.payment_status !== "paid") {
    // Completed but unpaid (e.g. async payment pending): record the
    // session state only — never mark paid without verified payment.
    await getDB()
      .collection(ORDERS_COLLECTION)
      .updateOne(
        { _id: order._id, status: "pending_payment" },
        {
          $set: {
            "payment.sessionStatus": "complete",
            updatedAt: new Date(),
          },
        },
        options
      );
    return { processed: "unpaid completion recorded" };
  }

  const now = new Date();
  const result = await getDB()
    .collection(ORDERS_COLLECTION)
    .updateOne(
      { _id: order._id, status: "pending_payment" },
      {
        $set: {
          status: "paid",
          "payment.paymentIntentId":
            extractPaymentIntentId(session) ??
            order.payment?.paymentIntentId ??
            null,
          "payment.sessionStatus": "complete",
          "payment.paidAt": now,
          updatedAt: now,
        },
      },
      options
    );
  if (result.modifiedCount === 0) {
    return { ignored: "already paid" };
  }

  // The order actually transitioned pending_payment -> paid in this
  // transaction: count one sale per purchased item (quantity 1 per
  // snapshot item today). Archived products still count when their
  // document exists. Duplicate/stale events never reach here — the
  // payment_events insert and the paid-status guard above return
  // first — so sales can never be incremented twice.
  for (const item of order.items || []) {
    if (!item?.productId) continue;
    const quantity =
      Number.isInteger(item.quantity) && item.quantity > 0 ? item.quantity : 1;
    await getDB()
      .collection(PRODUCTS_COLLECTION)
      .updateOne(
        { _id: item.productId },
        { $inc: { totalSales: quantity }, $set: { updatedAt: now } },
        options
      );
  }
  return { processed: "order marked paid" };
}

async function handleSessionExpired(session, options) {
  const orderObjectId = extractOrderId({ data: { object: session } });
  const order = await loadOrderOrNull(orderObjectId, options);
  if (!order) return { ignored: "order not found" };
  if (order.status === "paid") return { ignored: "already paid" };
  if (!order.payment?.sessionId || order.payment.sessionId !== session.id) {
    return { ignored: "stale session" };
  }
  await getDB()
    .collection(ORDERS_COLLECTION)
    .updateOne(
      { _id: order._id, status: "pending_payment" },
      {
        $set: {
          "payment.sessionStatus": "expired",
          updatedAt: new Date(),
        },
      },
      options
    );
  return { processed: "session expired" };
}

async function handlePaymentFailed(event, options) {
  const obj = event.data.object;
  const orderObjectId = extractOrderId(event);
  const order = await loadOrderOrNull(orderObjectId, options);
  if (!order) return { ignored: "order not found" };
  if (order.status === "paid") return { ignored: "already paid" };

  // Stale guard for payment-intent events: when the order already
  // knows its payment intent, only that intent may record errors.
  const intentId =
    event.type === "payment_intent.payment_failed"
      ? obj.id
      : extractPaymentIntentId(obj);
  if (
    order.payment?.paymentIntentId &&
    intentId &&
    order.payment.paymentIntentId !== intentId
  ) {
    return { ignored: "stale payment intent" };
  }
  if (
    event.type === "checkout.session.async_payment_failed" &&
    order.payment?.sessionId &&
    obj.id !== order.payment.sessionId
  ) {
    return { ignored: "stale session" };
  }

  await getDB()
    .collection(ORDERS_COLLECTION)
    .updateOne(
      { _id: order._id, status: "pending_payment" },
      {
        $set: {
          "payment.lastPaymentError": sanitizedPaymentError(obj),
          updatedAt: new Date(),
        },
      },
      options
    );
  return { processed: "payment failure recorded" };
}

export async function processStripeEvent(event) {
  if (!event?.id || !event?.type) {
    const err = new Error("Invalid Stripe event");
    err.statusCode = 400;
    throw err;
  }

  try {
    return await runGuardedMutation(async (session) => {
      const options = session ? { session } : {};
      const db = getDB();

      const existing = await db
        .collection(PAYMENT_EVENTS_COLLECTION)
        .findOne({ _id: event.id }, options);
      if (existing) {
        return { duplicate: true };
      }

      await db.collection(PAYMENT_EVENTS_COLLECTION).insertOne(
        {
          _id: event.id,
          type: event.type,
          orderId: extractOrderId(event),
          processedAt: new Date(),
        },
        options
      );

      const obj = event.data?.object ?? {};
      switch (event.type) {
        case "checkout.session.completed":
          return handleSessionCompleted(obj, options);
        case "checkout.session.expired":
          return handleSessionExpired(obj, options);
        case "checkout.session.async_payment_failed":
        case "payment_intent.payment_failed":
          return handlePaymentFailed(event, options);
        default:
          return { ignored: "unhandled event type" };
      }
    });
  } catch (err) {
    // Cross-process duplicate race: the winning event insert already
    // committed; acknowledge without repeating payment changes.
    if (err && (err.code === 11000 || err.codeName === "DuplicateKey")) {
      const existing = await getDB()
        .collection(PAYMENT_EVENTS_COLLECTION)
        .findOne({ _id: event.id });
      if (existing) return { duplicate: true };
    }
    throw err;
  }
}
