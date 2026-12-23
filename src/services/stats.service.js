import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import { ORDERS_COLLECTION } from "./checkout.service.js";
import { PRODUCTS_COLLECTION } from "./product.service.js";
import { REVIEWS_COLLECTION } from "./review.service.js";
import { USER_COLLECTION } from "./user.service.js";

// Dynamic dashboard statistics via MongoDB aggregation pipelines.
// Financial source of truth is the paid order snapshot
// (items.unitPrice charged at purchase, order.totalAmount) — never
// current product prices. Money is aggregated in integer cents
// ($round(unitPrice * 100) per item) and converted back to USD
// dollars only for the response. Identity always comes from the
// verified token's user id (controllers pass req.user.id); no
// client-supplied ids are accepted anywhere here.

const MONTHS_IN_SERIES = 12;

// ---------- Indexes (lazy, idempotent) ----------

let indexPromise = null;

export async function ensureStatsIndexes() {
  if (!indexPromise) {
    indexPromise = Promise.all([
      getDB()
        .collection(PRODUCTS_COLLECTION)
        .createIndex(
          { sellerId: 1, status: 1 },
          { name: "products_seller_status_idx" }
        )
        .catch(() => {}),
      getDB()
        .collection(PRODUCTS_COLLECTION)
        .createIndex(
          { status: 1, createdAt: -1 },
          { name: "products_status_created_idx" }
        )
        .catch(() => {}),
      getDB()
        .collection(ORDERS_COLLECTION)
        .createIndex(
          { buyerId: 1, status: 1, createdAt: -1 },
          { name: "orders_buyer_status_created_idx" }
        )
        .catch(() => {}),
      getDB()
        .collection(ORDERS_COLLECTION)
        .createIndex(
          { status: 1, createdAt: -1 },
          { name: "orders_status_created_idx" }
        )
        .catch(() => {}),
      getDB()
        .collection(USER_COLLECTION)
        .createIndex(
          { role: 1, createdAt: -1 },
          { name: "users_role_created_idx" }
        )
        .catch(() => {}),
    ]).catch((err) => {
      indexPromise = null;
      throw err;
    });
  }
  return indexPromise;
}

// ---------- Shared pipeline helpers ----------

// Quantity expression for a snapshot item: valid positive number
// quantity, otherwise 1 (current snapshots have no quantity field).
export function quantityExpr(itemPath) {
  return {
    $cond: [
      {
        $and: [
          { $isNumber: `${itemPath}.quantity` },
          { $gt: [`${itemPath}.quantity`, 0] },
        ],
      },
      `${itemPath}.quantity`,
      1,
    ],
  };
}

// Integer cents charged for one snapshot item.
export function itemCentsExpr(itemPath) {
  return {
    $multiply: [
      { $round: [{ $multiply: [`${itemPath}.unitPrice`, 100] }, 0] },
      quantityExpr(itemPath),
    ],
  };
}

// Effective paid date for monthly grouping/sorting.
export function paidDateExpr() {
  return { $ifNull: ["$payment.paidAt", "$createdAt"] };
}

export function monthKeyExpr(dateExpr) {
  return {
    $dateToString: { format: "%Y-%m", date: dateExpr, timezone: "UTC" },
  };
}

export function toMonthList(rows, build) {
  // Latest 12 calendar months (UTC), oldest first, zero-filled.
  const byMonth = new Map(rows.map((row) => [row._id, row]));
  const now = new Date();
  const result = [];
  for (let offset = MONTHS_IN_SERIES - 1; offset >= 0; offset -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
    const month = d.toISOString().slice(0, 7);
    result.push(build(month, byMonth.get(month)));
  }
  return result;
}

export function centsToDollars(cents) {
  return Math.round(Number(cents) || 0) / 100;
}

function toIsoString(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// ---------- Buyer stats ----------

export async function getBuyerStats(actorId) {
  await ensureStatsIndexes();
  const db = getDB();
  const buyerObjectId = new ObjectId(actorId);

  const [totals] = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      { $match: { buyerId: buyerObjectId, status: "paid" } },
      {
        $group: {
          _id: null,
          purchases: { $sum: 1 },
          spentCents: {
            $sum: { $round: [{ $multiply: ["$totalAmount", 100] }, 0] },
          },
        },
      },
    ])
    .toArray();

  const [downloadable] = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      { $match: { buyerId: buyerObjectId, status: "paid" } },
      { $unwind: "$items" },
      {
        $lookup: {
          from: PRODUCTS_COLLECTION,
          localField: "items.productId",
          foreignField: "_id",
          as: "product",
        },
      },
      { $unwind: "$product" },
      {
        $match: {
          "product.digitalFile.fileId": { $exists: true, $ne: null },
        },
      },
      { $group: { _id: "$items.productId" } },
      { $group: { _id: null, count: { $sum: 1 } } },
    ])
    .toArray();

  const totalReviews = await db.collection(REVIEWS_COLLECTION).countDocuments({
    buyerId: buyerObjectId,
    isRemoved: false,
  });

  const recentPurchaseRows = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      { $match: { buyerId: buyerObjectId, status: "paid" } },
      {
        $addFields: { effectiveDate: paidDateExpr() },
      },
      { $sort: { effectiveDate: -1, _id: -1 } },
      { $limit: 5 },
      {
        $project: {
          _id: 1,
          totalAmount: 1,
          effectiveDate: 1,
          items: {
            $map: {
              input: "$items",
              as: "item",
              in: {
                productId: { $toString: "$$item.productId" },
                name: "$$item.name",
                sellerName: "$$item.sellerName",
                unitPrice: "$$item.unitPrice",
                quantity: {
                  $cond: [
                    {
                      $and: [
                        { $isNumber: "$$item.quantity" },
                        { $gt: ["$$item.quantity", 0] },
                      ],
                    },
                    "$$item.quantity",
                    1,
                  ],
                },
              },
            },
          },
        },
      },
    ])
    .toArray();

  const recentDownloadRows = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      {
        $match: {
          buyerId: buyerObjectId,
          status: "paid",
          // $type (not $exists+$ne:null): the latter fails on array
          // subfields when a sibling item lacks the field entirely.
          "items.lastDownloadedAt": { $type: "date" },
        },
      },
      { $unwind: "$items" },
      { $match: { "items.lastDownloadedAt": { $type: "date" } } },
      { $sort: { "items.lastDownloadedAt": -1, _id: -1 } },
      { $limit: 5 },
      {
        $project: {
          _id: 0,
          orderId: { $toString: "$_id" },
          productId: { $toString: "$items.productId" },
          name: "$items.name",
          downloadedAt: { $toString: "$items.lastDownloadedAt" },
        },
      },
    ])
    .toArray();

  return {
    totalPurchases: totals?.purchases ?? 0,
    totalSpent: centsToDollars(totals?.spentCents),
    downloadableProducts: downloadable?.count ?? 0,
    totalReviews,
    recentPurchases: recentPurchaseRows.map((row) => ({
      orderId: String(row._id),
      date: toIsoString(row.effectiveDate),
      totalAmount: row.totalAmount,
      items: row.items || [],
    })),
    recentDownloads: recentDownloadRows.map((row) => ({
      orderId: row.orderId,
      productId: row.productId,
      name: row.name,
      downloadedAt: row.downloadedAt,
    })),
  };
}

// ---------- Seller stats ----------

export async function getSellerStats(actorId) {
  await ensureStatsIndexes();
  const db = getDB();
  const sellerObjectId = new ObjectId(actorId);

  const productCounts = await db
    .collection(PRODUCTS_COLLECTION)
    .aggregate([
      { $match: { sellerId: sellerObjectId } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ])
    .toArray();
  const countByStatus = {};
  let totalProducts = 0;
  for (const row of productCounts) {
    countByStatus[row._id] = row.count;
    totalProducts += row.count;
  }

  // Commission is 10% of each sale, rounded per item in cents;
  // net earnings are the remaining 90%.
  const itemCents = itemCentsExpr("$items");
  const commissionCentsExpr = {
    $round: [{ $multiply: [itemCents, 0.1] }, 0],
  };

  const [salesTotals] = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      { $match: { status: "paid", "items.sellerId": sellerObjectId } },
      { $unwind: "$items" },
      { $match: { "items.sellerId": sellerObjectId } },
      {
        $group: {
          _id: null,
          unitsSold: { $sum: quantityExpr("$items") },
          grossCents: { $sum: itemCents },
          commissionCents: { $sum: commissionCentsExpr },
        },
      },
    ])
    .toArray();

  const grossCents = Math.round(salesTotals?.grossCents ?? 0);
  const commissionCents = Math.round(salesTotals?.commissionCents ?? 0);

  const monthlyRows = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      { $match: { status: "paid", "items.sellerId": sellerObjectId } },
      { $unwind: "$items" },
      { $match: { "items.sellerId": sellerObjectId } },
      {
        $group: {
          _id: monthKeyExpr(paidDateExpr()),
          units: { $sum: quantityExpr("$items") },
          grossCents: { $sum: itemCents },
          commissionCents: { $sum: commissionCentsExpr },
        },
      },
    ])
    .toArray();

  const monthly = toMonthList(monthlyRows, (month, row) => {
    const gross = Math.round(row?.grossCents ?? 0);
    const commission = Math.round(row?.commissionCents ?? 0);
    return {
      month,
      unitsSold: row?.units ?? 0,
      grossSales: centsToDollars(gross),
      commission: centsToDollars(commission),
      earnings: centsToDollars(gross - commission),
    };
  });

  const [ratingRow] = await db
    .collection(REVIEWS_COLLECTION)
    .aggregate([
      { $match: { sellerId: sellerObjectId, isRemoved: false } },
      {
        $group: {
          _id: null,
          averageRating: { $avg: "$rating" },
          reviewCount: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const bestSellerRows = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      { $match: { status: "paid", "items.sellerId": sellerObjectId } },
      { $unwind: "$items" },
      { $match: { "items.sellerId": sellerObjectId } },
      {
        $group: {
          _id: "$items.productId",
          unitsSold: { $sum: quantityExpr("$items") },
          grossCents: { $sum: itemCents },
        },
      },
      { $sort: { unitsSold: -1, grossCents: -1, _id: 1 } },
      { $limit: 5 },
      {
        $lookup: {
          from: PRODUCTS_COLLECTION,
          localField: "_id",
          foreignField: "_id",
          as: "product",
        },
      },
      { $unwind: { path: "$product", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          productId: { $toString: "$_id" },
          name: { $ifNull: ["$product.name", "Deleted product"] },
          thumbnail: { $ifNull: ["$product.thumbnail", null] },
          unitsSold: 1,
          grossCents: 1,
        },
      },
    ])
    .toArray();

  const averageRating = ratingRow?.averageRating
    ? Math.round(ratingRow.averageRating * 10) / 10
    : 0;

  return {
    products: {
      total: totalProducts,
      approved: countByStatus.approved ?? 0,
      pending: countByStatus.pending ?? 0,
      rejected: countByStatus.rejected ?? 0,
      archived: countByStatus.archived ?? 0,
    },
    sales: {
      unitsSold: salesTotals?.unitsSold ?? 0,
      grossSales: centsToDollars(grossCents),
      commission: centsToDollars(commissionCents),
      netEarnings: centsToDollars(grossCents - commissionCents),
    },
    averageRating,
    reviewCount: ratingRow?.reviewCount ?? 0,
    monthly,
    bestSelling: bestSellerRows.map((row) => ({
      productId: row.productId,
      name: row.name,
      thumbnail: row.thumbnail ?? null,
      unitsSold: row.unitsSold,
      grossSales: centsToDollars(row.grossCents),
    })),
  };
}

// ---------- Admin stats ----------

export async function getAdminStats() {
  await ensureStatsIndexes();
  const db = getDB();

  const userRows = await db
    .collection(USER_COLLECTION)
    .aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }])
    .toArray();
  const roleCounts = {};
  let totalUsers = 0;
  for (const row of userRows) {
    roleCounts[row._id] = row.count;
    totalUsers += row.count;
  }

  const [productTotals] = await db
    .collection(PRODUCTS_COLLECTION)
    .aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          pending: {
            $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
          },
        },
      },
    ])
    .toArray();

  const [orderTotals] = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          verifiedRevenueCents: {
            $sum: {
              $cond: [
                { $eq: ["$status", "paid"] },
                { $round: [{ $multiply: ["$totalAmount", 100] }, 0] },
                0,
              ],
            },
          },
        },
      },
    ])
    .toArray();

  const monthlyOrderRows = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      { $match: { status: "paid" } },
      {
        $group: {
          _id: monthKeyExpr(paidDateExpr()),
          orders: { $sum: 1 },
          revenueCents: {
            $sum: { $round: [{ $multiply: ["$totalAmount", 100] }, 0] },
          },
        },
      },
    ])
    .toArray();

  const monthlyRegistrationRows = await db
    .collection(USER_COLLECTION)
    .aggregate([
      {
        $group: {
          _id: monthKeyExpr("$createdAt"),
          users: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const categoryRows = await db
    .collection(PRODUCTS_COLLECTION)
    .aggregate([
      {
        $group: {
          _id: { $ifNull: ["$categoryName", "Uncategorized"] },
          products: { $sum: 1 },
        },
      },
      { $sort: { products: -1, _id: 1 } },
    ])
    .toArray();

  return {
    users: {
      total: totalUsers,
      sellers: roleCounts.seller ?? 0,
      buyers: roleCounts.buyer ?? 0,
      admins: roleCounts.admin ?? 0,
    },
    products: {
      total: productTotals?.total ?? 0,
      pending: productTotals?.pending ?? 0,
    },
    orders: {
      total: orderTotals?.total ?? 0,
    },
    verifiedRevenue: centsToDollars(orderTotals?.verifiedRevenueCents),
    monthlySales: toMonthList(monthlyOrderRows, (month, row) => ({
      month,
      orders: row?.orders ?? 0,
      revenue: centsToDollars(row?.revenueCents),
    })),
    monthlyRegistrations: toMonthList(monthlyRegistrationRows, (month, row) => ({
      month,
      users: row?.users ?? 0,
    })),
    categoryDistribution: categoryRows.map((row) => ({
      category: row._id,
      products: row.products,
    })),
  };
}
