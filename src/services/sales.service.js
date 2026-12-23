import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import { ORDERS_COLLECTION } from "./checkout.service.js";
import {
  centsToDollars,
  ensureStatsIndexes,
  itemCentsExpr,
  monthKeyExpr,
  paidDateExpr,
  quantityExpr,
  toMonthList,
} from "./stats.service.js";

// Seller sales & earnings derived exclusively from paid order
// snapshots belonging to the authenticated seller. Money is
// aggregated in integer cents from the snapshot's charged
// unitPrice (never current product prices); commission is 10% per
// item rounded in cents, net earnings the remaining 90%. No buyer
// information is ever selected for seller responses.

// Per-item financial expressions shared by both endpoints.
const itemCents = itemCentsExpr("$items");
const commissionCentsExpr = {
  $round: [{ $multiply: [itemCents, 0.1] }, 0],
};

// Paid orders containing this seller's items, unwound to items and
// re-matched to this seller only (multi-seller orders expose just
// the caller's items).
function sellerItemsPipeline(sellerObjectId) {
  return [
    { $match: { status: "paid", "items.sellerId": sellerObjectId } },
    { $unwind: "$items" },
    { $match: { "items.sellerId": sellerObjectId } },
  ];
}

export async function listSellerSales(actorId) {
  await ensureStatsIndexes();
  const db = getDB();
  const sellerObjectId = new ObjectId(actorId);

  const rows = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      ...sellerItemsPipeline(sellerObjectId),
      {
        $addFields: {
          effectiveDate: paidDateExpr(),
          quantity: quantityExpr("$items"),
          grossCents: itemCents,
          commissionCents: commissionCentsExpr,
        },
      },
      { $sort: { effectiveDate: -1, _id: -1 } },
      {
        $project: {
          _id: 0,
          orderId: { $toString: "$_id" },
          productId: { $toString: "$items.productId" },
          productName: "$items.name",
          purchaseDate: { $toString: "$effectiveDate" },
          quantity: 1,
          grossCents: 1,
          commissionCents: 1,
        },
      },
    ])
    .toArray();

  return rows.map((row) => ({
    orderId: row.orderId,
    productId: row.productId,
    productName: row.productName ?? null,
    purchaseDate: row.purchaseDate,
    quantity: row.quantity,
    grossSale: centsToDollars(row.grossCents),
    commission: centsToDollars(row.commissionCents),
    netEarnings: centsToDollars(
      Math.round(row.grossCents) - Math.round(row.commissionCents)
    ),
  }));
}

export async function getSellerEarnings(actorId) {
  await ensureStatsIndexes();
  const db = getDB();
  const sellerObjectId = new ObjectId(actorId);

  const [totals] = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      ...sellerItemsPipeline(sellerObjectId),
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

  const monthlyRows = await db
    .collection(ORDERS_COLLECTION)
    .aggregate([
      ...sellerItemsPipeline(sellerObjectId),
      {
        $group: {
          _id: monthKeyExpr(paidDateExpr()),
          unitsSold: { $sum: quantityExpr("$items") },
          grossCents: { $sum: itemCents },
          commissionCents: { $sum: commissionCentsExpr },
        },
      },
    ])
    .toArray();

  const grossCents = Math.round(totals?.grossCents ?? 0);
  const commissionCents = Math.round(totals?.commissionCents ?? 0);

  return {
    totalGrossSales: centsToDollars(grossCents),
    totalCommission: centsToDollars(commissionCents),
    totalNetEarnings: centsToDollars(grossCents - commissionCents),
    totalUnitsSold: totals?.unitsSold ?? 0,
    // Latest 12 months (UTC), oldest first, zero-filled — same
    // series convention as the dashboard statistics endpoint.
    earningsHistory: toMonthList(monthlyRows, (month, row) => {
      const gross = Math.round(row?.grossCents ?? 0);
      const commission = Math.round(row?.commissionCents ?? 0);
      return {
        month,
        grossSales: centsToDollars(gross),
        commission: centsToDollars(commission),
        netEarnings: centsToDollars(gross - commission),
        unitsSold: row?.unitsSold ?? 0,
      };
    }),
  };
}

