import { getDB, getMongoClient } from "../config/db.js";
import {
  buildPagination,
  paginationWindow,
} from "./pagination.service.js";
import { USER_COLLECTION, findUserDocById } from "./user.service.js";

// Admin user management over the existing Better Auth "user"
// collection. No new collection is created: the Better Auth user
// document is authoritative for role/status, and existing JWTs are
// cross-checked against it by verifyToken (stale roles -> 401,
// blocked accounts -> 403).

export const USER_ROLES = ["buyer", "seller", "admin"];
export const ACCOUNT_STATUSES = ["active", "blocked"];

// Fields an admin may ever see. Passwords live in the separate
// Better Auth account collection and are never read here; no tokens,
// secrets, or provider data exist on the user document reads below.
const SERIALIZED_FIELDS = [
  "id",
  "name",
  "email",
  "image",
  "phone",
  "bio",
  "role",
  "status",
  "emailVerified",
  "createdAt",
  "updatedAt",
];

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

export function serializeUser(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    name: doc.name ?? null,
    email: doc.email ?? null,
    image: doc.image ?? null,
    phone: doc.phone ?? null,
    bio: doc.bio ?? null,
    role: doc.role ?? null,
    status: doc.status ?? null,
    emailVerified: Boolean(doc.emailVerified),
    createdAt: toIsoString(doc.createdAt),
    updatedAt: toIsoString(doc.updatedAt),
  };
}

export async function listUsers({ page = 1, pageSize = 12 } = {}) {
  const db = getDB();
  // Existing ordering preserved (oldest first); _id tiebreak only
  // makes page boundaries deterministic.
  const totalCount = await db.collection(USER_COLLECTION).countDocuments({});
  const { skip, limit } = paginationWindow(page, pageSize);
  const docs = await db
    .collection(USER_COLLECTION)
    .find({})
    .sort({ createdAt: 1, _id: 1 })
    .skip(skip)
    .limit(limit)
    .toArray();
  return {
    items: docs.map(serializeUser),
    pagination: buildPagination(totalCount, page, pageSize),
  };
}

export async function getUserById(id) {
  const doc = await findUserDocById(id);
  if (!doc) {
    throw httpError(404, "User not found");
  }
  return serializeUser(doc);
}

// ---------- Validation ----------

function validateRoleUpdate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Request body must be a JSON object");
  }

  // Arbitrary fields are rejected outright: role changes may only
  // ever carry the role itself, never status/email/etc.
  const extraFields = Object.keys(body).filter((key) => key !== "role");
  if (extraFields.length > 0) {
    throw httpError(400, "Only role may be updated");
  }

  const { role } = body;
  if (typeof role !== "string" || !USER_ROLES.includes(role)) {
    throw httpError(400, "Role must be one of: buyer, seller, admin");
  }
  return role;
}

// ---------- Mutation guards ----------

async function countActiveAdmins(options = {}) {
  const db = getDB();
  return db
    .collection(USER_COLLECTION)
    .countDocuments({ role: "admin", status: "active" }, options);
}

function isOnlyActiveAdmin(targetDoc, activeAdminCount) {
  return (
    targetDoc.role === "admin" &&
    targetDoc.status === "active" &&
    activeAdminCount <= 1
  );
}

// Serializes admin mutations within this process so the
// last-active-admin check and its update cannot interleave with
// another admin action. The MongoDB transaction below additionally
// makes the check-and-update atomic against other writers.
let mutationQueue = Promise.resolve();

function withMutationLock(operation) {
  const run = mutationQueue.then(operation, operation);
  mutationQueue = run.then(
    () => {},
    () => {}
  );
  return run;
}

function isTransactionUnsupported(err) {
  if (!err || err.statusCode) return false;
  const code = err.code;
  const message = String(err.message || "");
  return (
    code === 263 ||
    err.codeName === "IllegalOperation" ||
    /Transaction numbers are only allowed|Transactions are not supported/i.test(
      message
    )
  );
}

/**
 * Run check-and-update inside a MongoDB transaction when the
 * deployment supports it (our Atlas replica set does), falling back
 * to a plain locked execution on standalone deployments. Validation
 * errors (with statusCode) are never retried or fallen back.
 */
async function runGuardedMutation(operation) {
  return withMutationLock(async () => {
    const client = getMongoClient();
    const session = client.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        result = await operation(session);
      });
      return result;
    } catch (err) {
      if (isTransactionUnsupported(err)) {
        return operation(undefined);
      }
      throw err;
    } finally {
      await session.endSession().catch(() => {});
    }
  });
}

async function loadTargetOr404(targetId, options) {
  const doc = await findUserDocById(targetId, options);
  if (!doc) {
    throw httpError(404, "User not found");
  }
  return doc;
}

async function applyUserUpdate(targetDoc, setFields, options) {
  const db = getDB();
  const updated = await db.collection(USER_COLLECTION).findOneAndUpdate(
    { _id: targetDoc._id },
    { $set: { ...setFields, updatedAt: new Date() } },
    { ...options, returnDocument: "after" }
  );
  // Driver v7 returns the document directly wrapped as { value } in
  // ModifyResult-style responses on some paths; normalize both.
  const doc =
    updated && typeof updated === "object" && "value" in updated
      ? updated.value
      : updated;
  return serializeUser(doc || { ...targetDoc, ...setFields });
}

// ---------- Admin actions ----------

export async function updateUserRole(actorId, targetId, body) {
  const nextRole = validateRoleUpdate(body);

  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const target = await loadTargetOr404(targetId, options);

    if (String(target._id) === String(actorId) && nextRole !== "admin") {
      throw httpError(409, "You cannot demote your own account");
    }

    if (nextRole === target.role) {
      return serializeUser(target);
    }

    if (nextRole !== "admin") {
      const activeAdmins = await countActiveAdmins(options);
      if (isOnlyActiveAdmin(target, activeAdmins)) {
        throw httpError(
          409,
          "The last active admin cannot be demoted. Promote another user to admin first."
        );
      }
    }

    return applyUserUpdate(target, { role: nextRole }, options);
  });
}

export async function blockUser(actorId, targetId) {
  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const target = await loadTargetOr404(targetId, options);

    if (String(target._id) === String(actorId)) {
      throw httpError(409, "You cannot block your own account");
    }

    if (target.status === "blocked") {
      return serializeUser(target);
    }

    const activeAdmins = await countActiveAdmins(options);
    if (isOnlyActiveAdmin(target, activeAdmins)) {
      throw httpError(
        409,
        "The last active admin cannot be blocked. Promote another user to admin first."
      );
    }

    return applyUserUpdate(target, { status: "blocked" }, options);
  });
}

export async function unblockUser(actorId, targetId) {
  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const target = await loadTargetOr404(targetId, options);

    if (target.status === "active") {
      return serializeUser(target);
    }

    return applyUserUpdate(target, { status: "active" }, options);
  });
}

export { SERIALIZED_FIELDS, runGuardedMutation, withMutationLock };
