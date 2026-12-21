import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import {
  PRODUCTS_COLLECTION,
  isValidObjectId,
  serializePublicProduct,
} from "./product.service.js";
import { USER_COLLECTION, findUserDocById } from "./user.service.js";

// Public seller profiles over the existing Better Auth user and
// products collections. Only actual seller accounts are exposed,
// and only through a strict allowlist serializer: id, name, image,
// bio, and the approved product count. Email, phone, account
// status, and every other user field never leave the server.

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function serializePublicSeller(doc) {
  return {
    id: String(doc._id),
    name: doc.name ?? null,
    image: doc.image ?? null,
    bio: doc.bio ?? null,
  };
}

export async function getPublicSellerProfile(id) {
  if (!isValidObjectId(id)) {
    throw httpError(400, "Invalid seller id");
  }

  const user = await findUserDocById(id);
  // Blocked sellers lose all platform access, including public
  // visibility: their profile (and approved products) leave the
  // public marketplace. Status itself is never exposed — a blocked
  // seller is indistinguishable from a missing one publicly (404).
  if (!user || user.role !== "seller" || user.status === "blocked") {
    throw httpError(404, "Seller not found");
  }

  const db = getDB();
  // Approved products only: a single status field means approved
  // products are by construction non-archived. No aggregation and
  // no pagination — the matching documents are returned directly.
  const productDocs = await db
    .collection(PRODUCTS_COLLECTION)
    .find({ sellerId: new ObjectId(user._id), status: "approved" })
    .sort({ createdAt: -1, _id: -1 })
    .toArray();

  return {
    seller: {
      ...serializePublicSeller(user),
      approvedProductCount: productDocs.length,
    },
    products: productDocs.map(serializePublicProduct),
  };
}

/**
 * Featured creators: at most 4 active seller accounts that have at
 * least one approved (hence non-archived) product, ordered by
 * approved-product count descending. Counts use ordinary
 * per-seller countDocuments queries — no aggregation, no
 * pagination. Returns an empty array when nobody is eligible.
 */
export async function getFeaturedSellers() {
  const db = getDB();
  const sellers = await db
    .collection(USER_COLLECTION)
    .find({ role: "seller", status: "active" })
    .toArray();

  const withCounts = [];
  for (const sellerDoc of sellers) {
    const approvedProductCount = await db
      .collection(PRODUCTS_COLLECTION)
      .countDocuments({
        sellerId: new ObjectId(sellerDoc._id),
        status: "approved",
      });
    if (approvedProductCount > 0) {
      withCounts.push({ doc: sellerDoc, approvedProductCount });
    }
  }

  withCounts.sort((a, b) => {
    if (b.approvedProductCount !== a.approvedProductCount) {
      return b.approvedProductCount - a.approvedProductCount;
    }
    const aTime = a.doc.createdAt ? new Date(a.doc.createdAt).getTime() : 0;
    const bTime = b.doc.createdAt ? new Date(b.doc.createdAt).getTime() : 0;
    if (bTime !== aTime) return bTime - aTime;
    return String(a.doc._id).localeCompare(String(b.doc._id));
  });

  return withCounts.slice(0, 4).map(({ doc, approvedProductCount }) => ({
    ...serializePublicSeller(doc),
    approvedProductCount,
  }));
}
