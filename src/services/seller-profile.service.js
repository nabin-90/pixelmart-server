import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import {
  PRODUCTS_COLLECTION,
  isValidObjectId,
  serializePublicProduct,
} from "./product.service.js";
import { findUserDocById } from "./user.service.js";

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
  if (!user || user.role !== "seller") {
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
