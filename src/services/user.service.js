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
  const db = getDB();

  let doc = await db.collection(USER_COLLECTION).findOne({ _id: id });
  if (!doc && typeof id === "string" && /^[0-9a-fA-F]{24}$/.test(id)) {
    // Verified against the live database: the adapter stores _id as
    // an ObjectId while JWT subjects carry its 24-hex string form, so
    // the ObjectId lookup is the one that matches.
    doc = await db
      .collection(USER_COLLECTION)
      .findOne({ _id: new ObjectId(id) });
  }

  if (!doc) return null;

  return {
    id: String(doc._id),
    role: doc.role,
    status: doc.status,
  };
}
