import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";

// The Better Auth MongoDB adapter stores users in the singular "user"
// collection (verified against the live database structure). The
// database record is authoritative for current role/status — JWT
// claims alone are never trusted for authorization decisions.
const USER_COLLECTION = "user";

/**
 * Look up the current authorization-relevant fields for a user id.
 * Returns only { id, role, status }, or null when no such user exists.
 * Throws when the database is unavailable (callers map that to 503).
 */
export async function findUserById(id) {
  const doc = await findUserDocById(id);

  if (!doc) return null;

  return {
    id: String(doc._id),
    role: doc.role,
    status: doc.status,
  };
}

/**
 * Find the full Better Auth user document for an id, trying the raw
 * id first and then its ObjectId form (see findUserById above).
 * Accepts driver options such as a transaction session. Returns the
 * raw document or null — callers must serialize through an allowlist
 * before anything reaches a response.
 */
export async function findUserDocById(id, options = {}) {
  const db = getDB();

  let doc = await db
    .collection(USER_COLLECTION)
    .findOne({ _id: id }, options);
  if (!doc && typeof id === "string" && /^[0-9a-fA-F]{24}$/.test(id)) {
    doc = await db
      .collection(USER_COLLECTION)
      .findOne({ _id: new ObjectId(id) }, options);
  }

  return doc || null;
}

export { USER_COLLECTION };
