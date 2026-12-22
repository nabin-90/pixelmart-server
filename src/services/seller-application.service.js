import { ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import { isValidObjectId } from "./product.service.js";
import { USER_COLLECTION, findUserDocById } from "./user.service.js";
import { runGuardedMutation } from "./user-management.service.js";

// Seller applications over their own `seller_applications`
// collection. Applicants are Better Auth users referenced by
// ObjectId (the storage form of user._id / product.sellerId);
// approval promotes the applicant's user document to role "seller"
// inside the same transaction as the application status change.

export const SELLER_APPLICATIONS_COLLECTION = "seller_applications";
export const APPLICATION_STATUSES = ["pending", "approved", "rejected"];

const NOTE_MAX_LENGTH = 500;
const STORE_NAME_MAX_LENGTH = 120;
const STORE_DESCRIPTION_MAX_LENGTH = 500;
const REASON_MAX_LENGTH = 1000;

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

export function serializeApplication(doc) {
  return {
    id: String(doc._id),
    applicantId: String(doc.applicantId),
    status: doc.status,
    // Legacy records submitted before these fields existed simply
    // serialize as null.
    storeName: doc.storeName ?? null,
    storeDescription: doc.storeDescription ?? null,
    applicationNote: doc.applicationNote ?? null,
    rejectionReason: doc.rejectionReason ?? null,
    reviewedBy: doc.reviewedBy ? String(doc.reviewedBy) : null,
    reviewedAt: toIsoString(doc.reviewedAt),
    createdAt: toIsoString(doc.createdAt),
    updatedAt: toIsoString(doc.updatedAt),
  };
}

export function serializeApplicationApplicant(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    name: doc.name ?? null,
    email: doc.email ?? null,
    image: doc.image ?? null,
    bio: doc.bio ?? null,
  };
}

async function serializeWithApplicant(doc, options = {}) {
  const applicant = await findUserDocById(doc.applicantId, options);
  return {
    ...serializeApplication(doc),
    applicant: serializeApplicationApplicant(applicant),
  };
}

// ---------- Index ----------

// Idempotent partial unique index: at most one pending application
// per applicant, enforced by MongoDB itself even under concurrency.
// Created lazily on first use and memoized for the process.
let indexPromise = null;

async function ensureIndexes() {
  if (!indexPromise) {
    indexPromise = getDB()
      .collection(SELLER_APPLICATIONS_COLLECTION)
      .createIndex(
        { applicantId: 1 },
        {
          unique: true,
          name: "seller_applications_pending_applicant_uidx",
          partialFilterExpression: { status: "pending" },
        }
      )
      .catch((err) => {
        indexPromise = null;
        throw err;
      });
  }
  return indexPromise;
}

export { ensureIndexes };

// ---------- Validation ----------

function assertPlainObject(body, { allowEmpty = false } = {}) {
  if (body === undefined && allowEmpty) return {};
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Request body must be a JSON object");
  }
  return body;
}

function assertOnlyFields(body, allowedFields) {
  const extra = Object.keys(body).filter((key) => !allowedFields.includes(key));
  if (extra.length > 0) {
    throw httpError(400, `Only ${allowedFields.join(", ")} may be updated`);
  }
}

function validateRequiredText(body, field, maxLength) {
  const value = body[field];
  if (value === undefined || value === null) {
    throw httpError(400, `${field} is required`);
  }
  if (typeof value !== "string") {
    throw httpError(400, `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    throw httpError(400, `${field} is required`);
  }
  if (trimmed.length > maxLength) {
    throw httpError(400, `${field} must be at most ${maxLength} characters`);
  }
  return trimmed;
}

function validateApplicationNote(body) {
  const { applicationNote } = body;
  if (applicationNote === undefined || applicationNote === null) return null;
  if (typeof applicationNote !== "string") {
    throw httpError(400, "applicationNote must be a string");
  }
  const trimmed = applicationNote.trim();
  if (trimmed === "") return null;
  if (trimmed.length > NOTE_MAX_LENGTH) {
    throw httpError(
      400,
      `applicationNote must be at most ${NOTE_MAX_LENGTH} characters`
    );
  }
  return trimmed;
}

function validateRejectionReason(body) {
  const { reason } = body;
  if (typeof reason !== "string" || !reason.trim()) {
    throw httpError(400, "A rejection reason is required");
  }
  const trimmed = reason.trim();
  if (trimmed.length > REASON_MAX_LENGTH) {
    throw httpError(
      400,
      `Rejection reason must be at most ${REASON_MAX_LENGTH} characters`
    );
  }
  return trimmed;
}

function validateApproveBody(body) {
  const parsed = assertPlainObject(body, { allowEmpty: true });
  if (Object.keys(parsed).length > 0) {
    throw httpError(400, "No fields may be updated when approving");
  }
}

function resolveApplicationId(id) {
  if (!isValidObjectId(id)) {
    throw httpError(400, "Invalid seller application id");
  }
  return new ObjectId(id);
}

async function loadApplicationOr404(objectId, options = {}) {
  const doc = await getDB()
    .collection(SELLER_APPLICATIONS_COLLECTION)
    .findOne({ _id: objectId }, options);
  if (!doc) {
    throw httpError(404, "Seller application not found");
  }
  return doc;
}

function isDuplicatePendingError(err) {
  return err && (err.code === 11000 || err.codeName === "DuplicateKey");
}

// ---------- Buyer actions ----------

export async function submitApplication(actorId, body) {
  const parsed = assertPlainObject(body, { allowEmpty: true });
  assertOnlyFields(parsed, [
    "storeName",
    "storeDescription",
    "applicationNote",
  ]);
  const storeName = validateRequiredText(
    parsed,
    "storeName",
    STORE_NAME_MAX_LENGTH
  );
  const storeDescription = validateRequiredText(
    parsed,
    "storeDescription",
    STORE_DESCRIPTION_MAX_LENGTH
  );
  const applicationNote = validateApplicationNote(parsed);

  await ensureIndexes();

  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const db = getDB();
    const applicantObjectId = new ObjectId(actorId);

    const applicant = await findUserDocById(applicantObjectId, options);
    if (!applicant) {
      throw httpError(404, "User not found");
    }
    if (applicant.status === "blocked") {
      throw httpError(403, "Account is blocked");
    }
    if (applicant.role !== "buyer") {
      throw httpError(403, "Only buyers can submit a seller application");
    }

    const existingPending = await db
      .collection(SELLER_APPLICATIONS_COLLECTION)
      .findOne(
        { applicantId: applicantObjectId, status: "pending" },
        options
      );
    if (existingPending) {
      throw httpError(409, "You already have a pending seller application");
    }

    const now = new Date();
    const doc = {
      applicantId: applicantObjectId,
      status: "pending",
      storeName,
      storeDescription,
      applicationNote,
      rejectionReason: null,
      reviewedBy: null,
      reviewedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    let inserted;
    try {
      const result = await db
        .collection(SELLER_APPLICATIONS_COLLECTION)
        .insertOne(doc, options);
      inserted = { ...doc, _id: result.insertedId };
    } catch (err) {
      // Lost a race against the partial unique index.
      if (isDuplicatePendingError(err)) {
        throw httpError(409, "You already have a pending seller application");
      }
      throw err;
    }
    return serializeApplication(inserted);
  });
}

export async function getMyLatestApplication(actorId) {
  const db = getDB();
  const doc = await db
    .collection(SELLER_APPLICATIONS_COLLECTION)
    .find({ applicantId: new ObjectId(actorId) })
    .sort({ createdAt: -1, _id: -1 })
    .limit(1)
    .next();
  return doc ? serializeApplication(doc) : null;
}

// ---------- Admin actions ----------

export async function listApplications({ status } = {}) {
  if (status !== undefined && !APPLICATION_STATUSES.includes(status)) {
    throw httpError(400, "Invalid status filter");
  }
  const db = getDB();
  const filter = status ? { status } : {};
  const docs = await db
    .collection(SELLER_APPLICATIONS_COLLECTION)
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .toArray();
  return Promise.all(docs.map((doc) => serializeWithApplicant(doc)));
}

export async function getApplicationById(id) {
  const objectId = resolveApplicationId(id);
  const doc = await loadApplicationOr404(objectId);
  return serializeWithApplicant(doc);
}

export async function approveApplication(actorId, id, body) {
  validateApproveBody(body);
  const objectId = resolveApplicationId(id);
  const reviewerObjectId = new ObjectId(actorId);

  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const db = getDB();

    const application = await loadApplicationOr404(objectId, options);
    if (application.status !== "pending") {
      throw httpError(409, "This application has already been reviewed");
    }

    const applicant = await findUserDocById(application.applicantId, options);
    if (!applicant) {
      throw httpError(409, "Applicant account no longer exists");
    }
    if (applicant.status === "blocked") {
      throw httpError(409, "A blocked account cannot be approved");
    }

    const now = new Date();
    const updated = await db
      .collection(SELLER_APPLICATIONS_COLLECTION)
      .findOneAndUpdate(
        { _id: application._id, status: "pending" },
        {
          $set: {
            status: "approved",
            rejectionReason: null,
            reviewedBy: reviewerObjectId,
            reviewedAt: now,
            updatedAt: now,
          },
        },
        { ...options, returnDocument: "after" }
      );
    const updatedDoc =
      updated && typeof updated === "object" && "value" in updated
        ? updated.value
        : updated;
    if (!updatedDoc) {
      throw httpError(409, "This application has already been reviewed");
    }

    // Promote buyers only. Applicants already promoted to seller (or
    // admin) through manual admin role management keep their role.
    if (applicant.role === "buyer") {
      await db
        .collection(USER_COLLECTION)
        .updateOne(
          { _id: applicant._id },
          { $set: { role: "seller", updatedAt: now } },
          options
        );
    }

    return serializeWithApplicant(updatedDoc, options);
  });
}

export async function rejectApplication(actorId, id, body) {
  const parsed = assertPlainObject(body);
  const extra = Object.keys(parsed).filter((key) => key !== "reason");
  if (extra.length > 0) {
    throw httpError(400, "Only reason may be provided when rejecting");
  }
  const rejectionReason = validateRejectionReason(parsed);
  const objectId = resolveApplicationId(id);
  const reviewerObjectId = new ObjectId(actorId);

  return runGuardedMutation(async (session) => {
    const options = session ? { session } : {};
    const db = getDB();

    const application = await loadApplicationOr404(objectId, options);
    if (application.status !== "pending") {
      throw httpError(409, "This application has already been reviewed");
    }

    const now = new Date();
    const updated = await db
      .collection(SELLER_APPLICATIONS_COLLECTION)
      .findOneAndUpdate(
        { _id: application._id, status: "pending" },
        {
          $set: {
            status: "rejected",
            rejectionReason,
            reviewedBy: reviewerObjectId,
            reviewedAt: now,
            updatedAt: now,
          },
        },
        { ...options, returnDocument: "after" }
      );
    const updatedDoc =
      updated && typeof updated === "object" && "value" in updated
        ? updated.value
        : updated;
    if (!updatedDoc) {
      throw httpError(409, "This application has already been reviewed");
    }

    return serializeWithApplicant(updatedDoc, options);
  });
}
