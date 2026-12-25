import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { GridFSBucket, ObjectId } from "mongodb";

import { getDB } from "../config/db.js";
import { PRODUCTS_COLLECTION } from "./product.service.js";

// Private digital product files in MongoDB GridFS (bucket
// `product_files`). Files are never exposed through public URLs —
// this phase stores bytes + metadata only; authenticated download
// minting arrives in a later phase. Uploads stream from a temp
// disk file (multer) into GridFS without loading the whole file
// into memory.

export const PRODUCT_FILES_BUCKET = "product_files";
export const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;

const MIME_BY_EXTENSION = {
  ".zip": "application/zip",
  ".epub": "application/epub+zip",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".txt": "text/plain",
  ".mp4": "video/mp4",
};

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function getBucket() {
  return new GridFSBucket(getDB(), { bucketName: PRODUCT_FILES_BUCKET });
}

/**
 * Browser-reported MIME aliases equivalent to the canonical type
 * for an extension (mirrors the client validator). Windows Chrome
 * reports ZIP files as `application/x-zip-compressed`; the generic
 * `application/octet-stream` (and empty values) mean the browser
 * could not determine a type, so the extension governs and the
 * signature checks below remain authoritative. Concrete mismatches
 * are still rejected. Stored mimeType is always the canonical one.
 */
const MIME_ALIASES_BY_EXTENSION = {
  ".zip": ["application/x-zip-compressed"],
};

const GENERIC_MIME_TYPE = "application/octet-stream";

export function normalizeMimeType(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .split(";")[0]
    .trim();
}

export function isCompatibleMimeType(extension, rawMimeType) {
  const canonicalMime = MIME_BY_EXTENSION[extension];
  if (!canonicalMime) return false;
  const mime = normalizeMimeType(rawMimeType);
  if (!mime) return true;
  if (mime === canonicalMime || mime === GENERIC_MIME_TYPE) return true;
  return (MIME_ALIASES_BY_EXTENSION[extension] || []).includes(mime);
}

function extensionOf(originalName) {
  const lower = String(originalName || "").toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot > 0 ? lower.slice(dot) : "";
}

/**
 * Reduce a client-supplied filename to a safe display name: no path
 * segments, no control characters, bounded length. The storage key
 * itself is always server-generated.
 */
export function sanitizeOriginalName(originalName) {
  const base = String(originalName || "")
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return base || "file";
}

async function readSample(tempPath, byteCount) {
  const handle = await open(tempPath, "r");
  try {
    const buffer = Buffer.alloc(byteCount);
    const { bytesRead } = await handle.read(buffer, 0, byteCount, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function hasSignature(sample, extension) {
  switch (extension) {
    case ".zip":
    case ".epub":
      return (
        sample[0] === 0x50 &&
        sample[1] === 0x4b &&
        ((sample[2] === 0x03 && sample[3] === 0x04) ||
          (sample[2] === 0x05 && sample[3] === 0x06) ||
          (sample[2] === 0x07 && sample[3] === 0x08))
      );
    case ".pdf":
      return sample.subarray(0, 4).toString("latin1") === "%PDF";
    case ".png":
      return (
        sample[0] === 0x89 &&
        sample[1] === 0x50 &&
        sample[2] === 0x4e &&
        sample[3] === 0x47
      );
    case ".jpg":
    case ".jpeg":
      return sample[0] === 0xff && sample[1] === 0xd8 && sample[2] === 0xff;
    case ".gif": {
      const head = sample.subarray(0, 6).toString("latin1");
      return head === "GIF87a" || head === "GIF89a";
    }
    case ".webp":
      return (
        sample.subarray(0, 4).toString("latin1") === "RIFF" &&
        sample.subarray(8, 12).toString("latin1") === "WEBP"
      );
    case ".mp4":
      return sample.subarray(4, 8).toString("latin1") === "ftyp";
    case ".txt":
      return !sample.includes(0);
    default:
      return false;
  }
}

/**
 * Validate a byte sample against the extension/MIME/signature
 * allowlist. Shared by the single-shot temp-file path and chunked
 * finalization (which reads its sample from the first chunk).
 */
export function validateFileSample({ sample, originalName, mimeType, sizeBytes }) {
  if (sizeBytes > MAX_FILE_SIZE_BYTES) {
    throw httpError(413, "File exceeds the maximum size of 100 MB");
  }
  if (sizeBytes === 0) {
    throw httpError(400, "File is empty");
  }

  const extension = extensionOf(originalName);
  const canonicalMime = MIME_BY_EXTENSION[extension];
  if (!canonicalMime) {
    throw httpError(400, "Unsupported file type");
  }
  if (!isCompatibleMimeType(extension, mimeType)) {
    throw httpError(400, "File type does not match its extension");
  }

  if (!sample || !hasSignature(sample, extension)) {
    throw httpError(400, "File content does not match its type");
  }
  // NOTE: .txt UTF-8/NUL validation deliberately does NOT happen
  // on this sample (it would both miss later bytes and false-reject
  // multibyte characters split at the sample boundary). Callers run
  // the streaming validator below over the entire file instead.

  return {
    extension,
    mimeType: canonicalMime,
    originalName: sanitizeOriginalName(originalName),
    sizeBytes,
  };
}

/**
 * Validate an uploaded temp file against the extension/MIME/
 * signature allowlist. Returns the canonical metadata to persist.
 */
/**
 * Streaming whole-file TXT validator: NUL scan + fatal UTF-8
 * decoding across every buffer, carrying multibyte sequences
 * across arbitrary boundaries via `{ stream: true }` and flushing
 * at the end to catch incomplete trailing sequences. Never
 * buffers the whole file.
 */
export function createTxtStreamValidator() {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const fail = () => {
    throw httpError(400, "File content does not match its type");
  };
  return {
    push(buffer) {
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      if (buf.includes(0)) fail();
      try {
        decoder.decode(buf, { stream: true });
      } catch {
        fail();
      }
    },
    finish() {
      try {
        decoder.decode();
      } catch {
        fail();
      }
    },
  };
}

export async function validateTxtStream(chunksIterable) {
  const validator = createTxtStreamValidator();
  for await (const chunk of chunksIterable) {
    validator.push(chunk);
  }
  validator.finish();
}

export async function validateDigitalFile({ tempPath, originalName, mimeType, sizeBytes }) {
  if (!tempPath || sizeBytes == null) {
    throw httpError(400, "A file is required");
  }
  const extension = extensionOf(originalName);
  const sample = await readSample(tempPath, extension === ".txt" ? 8192 : 16);
  const validated = validateFileSample({ sample, originalName, mimeType, sizeBytes });
  if (extension === ".txt") {
    await validateTxtStream(createReadStream(tempPath));
  }
  return validated;
}

// ---------- GridFS operations ----------

export async function storeFile({ productId, tempPath, validated }) {
  const bucket = getBucket();
  const storageFilename = `${productId}-${randomUUID()}${validated.extension}`;
  const uploadStream = bucket.openUploadStream(storageFilename, {
    contentType: validated.mimeType,
    metadata: { productId: String(productId), kind: "digital-product" },
  });

  await new Promise((resolve, reject) => {
    const readStream = createReadStream(tempPath);
    readStream.on("error", reject);
    uploadStream.on("error", reject);
    uploadStream.on("finish", resolve);
    readStream.pipe(uploadStream);
  });

  const fileDoc = await bucket.find({ _id: uploadStream.id }).next();
  return {
    fileId: uploadStream.id,
    sizeBytes: fileDoc?.length ?? validated.sizeBytes,
  };
}

export async function deleteStoredFile(fileId) {
  if (!fileId) return;
  await getBucket().delete(new ObjectId(fileId));
}

export async function getStoredFile(fileId) {
  if (!fileId) return null;
  return getBucket().find({ _id: new ObjectId(fileId) }).next();
}

/**
 * Open a read stream over a stored GridFS file. Callers stream it
 * straight to the HTTP response — the file is never loaded fully
 * into memory and no public URL is ever minted.
 */
export function openStoredFileStream(fileId) {
  return getBucket().openDownloadStream(new ObjectId(fileId));
}

// ---------- Attach orchestration ----------

/**
 * Store a validated upload and point the product at it.
 * Order of operations keeps storage/DB consistent:
 *   1. validate (nothing stored on failure)
 *   2. store the new GridFS object
 *   3. update product metadata (any info change returns it to
 *      pending review, mirroring updateProduct)
 *   4. on DB failure, delete the newly stored object (compensation)
 *   5. only after a successful swap, best-effort delete the old file
 * Dependencies are injectable for focused failure tests.
 */
export async function attachDigitalFile(productDoc, file, deps = {}) {
  const store = deps.storeFile || storeFile;

  const validated = await validateDigitalFile(file);

  let stored;
  try {
    stored = await store({
      productId: productDoc._id,
      tempPath: file.tempPath,
      validated,
    });
  } catch {
    throw httpError(502, "File storage failed");
  }

  return attachStoredFile(
    productDoc,
    { fileId: stored.fileId, sizeBytes: stored.sizeBytes, validated },
    deps
  );
}

/**
 * Point a product at an already-stored GridFS file (steps 3–5 of
 * the attach orchestration above). Chunked finalization calls
 * this directly with its assembled file.
 */
export async function attachStoredFile(productDoc, { fileId, sizeBytes, validated }, deps = {}) {
  const remove = deps.deleteStoredFile || deleteStoredFile;
  const updateProduct = deps.updateProductFileMetadata || defaultUpdateMetadata;

  const stored = { fileId, sizeBytes };
  const now = new Date();
  const digitalFile = {
    fileId: stored.fileId,
    originalName: validated.originalName,
    mimeType: validated.mimeType,
    sizeBytes: stored.sizeBytes,
    uploadedAt: now,
  };

  let updated;
  try {
    updated = await updateProduct(productDoc._id, {
      digitalFile,
      fileType: validated.extension.replace(".", "").toUpperCase(),
      fileSize: stored.sizeBytes,
      status: "pending",
      rejectionReason: null,
      updatedAt: now,
    });
  } catch (err) {
    await remove(stored.fileId).catch(() => {});
    throw err;
  }

  const previousFileId = productDoc.digitalFile?.fileId;
  if (previousFileId && String(previousFileId) !== String(stored.fileId)) {
    await remove(previousFileId).catch(() => {});
  }

  return updated;
}

// ---------- Chunked uploads (Vercel-compatible) ----------
//
// Large single-request uploads cannot cross Vercel's ~4.5MB
// incoming-body limit, so sellers upload 3MiB raw chunks instead.
// Each chunk and one zero-byte manifest are temporary GridFS files
// in the SAME bucket (metadata.kind discriminates them); no new
// collection is created and temp chunks are never referenced by
// products or public serializers. Finalization streams chunks in
// index order into the real digital-product file and attaches it
// through attachStoredFile above. Sessions expire after 24h and
// are swept lazily (no cron/background workers).

export const CHUNK_SIZE_BYTES = 3 * 1024 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const FINALIZE_LEASE_MS = 10 * 60 * 1000;
const SESSION_KIND = "upload-session";
const CHUNK_KIND = "upload-chunk";

let chunkIndexPromise = null;

const LEGACY_CHUNK_INDEX = "product_files_session_chunk_idx";
const UNIQUE_CHUNK_INDEX = "product_files_session_chunk_uidx";

export async function ensureChunkIndexes() {
  if (!chunkIndexPromise) {
    chunkIndexPromise = (async () => {
      const files = getDB().collection("product_files.files");
      const existing = await files.indexes();
      if (existing.some((idx) => idx.name === UNIQUE_CHUNK_INDEX)) {
        return;
      }
      // Migration safety: never delete data to force the unique
      // index. If pre-existing duplicate (sessionId, index) chunk
      // records exist (possible under the old non-unique index),
      // fail loudly instead so they can be cleaned up deliberately.
      const duplicate = await files
        .aggregate([
          { $match: { "metadata.kind": CHUNK_KIND } },
          {
            $group: {
              _id: { s: "$metadata.sessionId", i: "$metadata.index" },
              n: { $sum: 1 },
            },
          },
          { $match: { n: { $gt: 1 } } },
          { $limit: 1 },
        ])
        .next();
      if (duplicate) {
        throw new Error(
          "Duplicate upload chunks already exist; clean them up before enabling the unique chunk index"
        );
      }
      if (existing.some((idx) => idx.name === LEGACY_CHUNK_INDEX)) {
        await files.dropIndex(LEGACY_CHUNK_INDEX);
      }
      await files.createIndex(
        { "metadata.sessionId": 1, "metadata.index": 1 },
        {
          name: UNIQUE_CHUNK_INDEX,
          unique: true,
          partialFilterExpression: { "metadata.kind": CHUNK_KIND },
        }
      );
    })().catch((err) => {
      chunkIndexPromise = null;
      throw err;
    });
  }
  return chunkIndexPromise;
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function findManifest(sessionId) {
  return getBucket()
    .find({ "metadata.sessionId": sessionId, "metadata.kind": SESSION_KIND })
    .next();
}

async function findChunks(sessionId) {
  const docs = await getBucket()
    .find({ "metadata.sessionId": sessionId, "metadata.kind": CHUNK_KIND })
    .toArray();
  return docs.sort((a, b) => (a.metadata?.index ?? 0) - (b.metadata?.index ?? 0));
}

async function deleteSessionFiles(manifest) {
  const bucket = getBucket();
  const chunks = await findChunks(manifest.metadata.sessionId);
  for (const chunk of chunks) {
    await bucket.delete(chunk._id).catch(() => {});
  }
  await bucket.delete(manifest._id).catch(() => {});
}

async function sweepExpiredSessions(sellerId) {
  const nowIso = new Date().toISOString();
  const expired = await getBucket()
    .find({
      "metadata.kind": SESSION_KIND,
      "metadata.sellerId": String(sellerId),
      "metadata.expiresAt": { $lt: nowIso },
    })
    .toArray();
  for (const manifest of expired) {
    await deleteSessionFiles(manifest);
  }
}

function isExpired(manifest) {
  return new Date(manifest.metadata.expiresAt).getTime() < Date.now();
}

async function loadSessionOr404(sessionId, { productId, sellerId }) {
  await ensureChunkIndexes();
  const manifest = await findManifest(sessionId);
  if (
    !manifest ||
    String(manifest.metadata.productId) !== String(productId) ||
    String(manifest.metadata.sellerId) !== String(sellerId)
  ) {
    throw httpError(404, "Upload session not found");
  }
  if (manifest.metadata.status === "uploading" && isExpired(manifest)) {
    await deleteSessionFiles(manifest);
    throw httpError(410, "Upload session has expired. Please start a new upload.");
  }
  return manifest;
}

export async function createUploadSession(productDoc, sellerId, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Request body must be a JSON object");
  }
  const extra = Object.keys(body).filter(
    (key) => !["fileName", "mimeType", "sizeBytes"].includes(key)
  );
  if (extra.length > 0) {
    throw httpError(400, "Only fileName, mimeType and sizeBytes may be provided");
  }
  const { fileName, mimeType, sizeBytes } = body;
  if (typeof fileName !== "string" || !fileName.trim()) {
    throw httpError(400, "fileName is required");
  }
  if (!Number.isInteger(sizeBytes)) {
    throw httpError(400, "sizeBytes must be an integer");
  }
  if (sizeBytes > MAX_FILE_SIZE_BYTES) {
    throw httpError(413, "File exceeds the maximum size of 100 MB");
  }
  if (sizeBytes < 1) {
    throw httpError(400, "File is empty");
  }
  const extension = extensionOf(fileName);
  const canonicalMime = MIME_BY_EXTENSION[extension];
  if (!canonicalMime) {
    throw httpError(400, "Unsupported file type");
  }
  if (!isCompatibleMimeType(extension, mimeType)) {
    throw httpError(400, "File type does not match its extension");
  }

  await ensureChunkIndexes();
  await sweepExpiredSessions(sellerId);

  const sessionId = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const totalChunks = Math.ceil(sizeBytes / CHUNK_SIZE_BYTES);
  const bucket = getBucket();
  const uploadStream = bucket.openUploadStream(`upload-session-${sessionId}`, {
    contentType: "application/json",
    metadata: {
      kind: SESSION_KIND,
      sessionId,
      productId: String(productDoc._id),
      sellerId: String(sellerId),
      status: "uploading",
      originalName: sanitizeOriginalName(fileName),
      mimeType: canonicalMime,
      extension,
      sizeBytes,
      chunkSize: CHUNK_SIZE_BYTES,
      totalChunks,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    },
  });
  await new Promise((resolve, reject) => {
    uploadStream.on("error", reject);
    uploadStream.on("finish", resolve);
    uploadStream.end();
  });

  return {
    sessionId,
    chunkSize: CHUNK_SIZE_BYTES,
    totalChunks,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function getUploadSessionStatus(productDoc, sellerId, sessionId) {
  const manifest = await loadSessionOr404(sessionId, {
    productId: productDoc._id,
    sellerId,
  });
  const chunks = await findChunks(sessionId);
  return {
    sessionId,
    status: manifest.metadata.status,
    totalChunks: manifest.metadata.totalChunks,
    chunkSize: manifest.metadata.chunkSize,
    sizeBytes: manifest.metadata.sizeBytes,
    expiresAt: manifest.metadata.expiresAt,
    receivedIndexes: chunks.map((c) => c.metadata.index),
  };
}

export async function putUploadChunk(productDoc, sellerId, sessionId, index, buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw httpError(400, "Chunk body must be raw bytes");
  }
  if (!Number.isInteger(index) || index < 0) {
    throw httpError(400, "Invalid chunk index");
  }
  const manifest = await loadSessionOr404(sessionId, {
    productId: productDoc._id,
    sellerId,
  });
  const meta = manifest.metadata;
  if (meta.status !== "uploading") {
    throw httpError(409, "Upload session is no longer accepting chunks");
  }
  if (index >= meta.totalChunks) {
    throw httpError(400, "Chunk index out of range");
  }
  const expectedLength =
    index < meta.totalChunks - 1
      ? meta.chunkSize
      : meta.sizeBytes - index * meta.chunkSize;
  if (buffer.length !== expectedLength) {
    throw httpError(
      400,
      `Chunk size mismatch: expected ${expectedLength} bytes, received ${buffer.length}`
    );
  }

  const hash = sha256Hex(buffer);
  const bucket = getBucket();
  const existing = await bucket
    .find({
      "metadata.sessionId": sessionId,
      "metadata.kind": CHUNK_KIND,
      "metadata.index": index,
    })
    .next();
  if (existing) {
    if (existing.length === buffer.length && existing.metadata?.sha256 === hash) {
      return { sessionId, index, duplicate: true };
    }
    throw httpError(409, "Conflicting chunk already received for this index");
  }

  const uploadStream = bucket.openUploadStream(`${sessionId}-${index}.part`, {
    contentType: "application/octet-stream",
    metadata: {
      kind: CHUNK_KIND,
      sessionId,
      index,
      productId: String(productDoc._id),
      sellerId: String(sellerId),
      sha256: hash,
    },
  });
  try {
    await new Promise((resolve, reject) => {
      uploadStream.on("error", reject);
      uploadStream.on("finish", resolve);
      uploadStream.end(buffer);
    });
  } catch (err) {
    // Clean up ONLY this loser's own GridFS file (never the winner's
    // distinct file) so no orphan chunk data remains either way.
    await bucket.delete(uploadStream.id).catch(() => {});
    await getDB()
      .collection("product_files.chunks")
      .deleteMany({ files_id: uploadStream.id })
      .catch(() => {});
    const isDuplicateKey =
      err?.code === 11000 || err?.codeName === "DuplicateKey";
    if (!isDuplicateKey) throw err;
    // Lost a concurrent-insert race: evaluate against the winner.
    const winner = await bucket
      .find({
        "metadata.sessionId": sessionId,
        "metadata.kind": CHUNK_KIND,
        "metadata.index": index,
      })
      .next();
    if (winner && winner.length === buffer.length && winner.metadata?.sha256 === hash) {
      return { sessionId, index, duplicate: true };
    }
    throw httpError(409, "Conflicting chunk already received for this index");
  }
  return { sessionId, index, duplicate: false };
}

async function readStreamHead(fileId, byteCount) {
  const stream = getBucket().openDownloadStream(fileId);
  const parts = [];
  let collected = 0;
  for await (const chunk of stream) {
    parts.push(chunk);
    collected += chunk.length;
    if (collected >= byteCount) break;
  }
  stream.destroy();
  return Buffer.concat(parts).subarray(0, byteCount);
}

export async function completeUploadSession(productDoc, sellerId, sessionId, deps = {}) {
  const updateMetadata = deps.updateProductFileMetadata || defaultUpdateMetadata;
  const manifest = await loadSessionOr404(sessionId, {
    productId: productDoc._id,
    sellerId,
  });
  const files = getDB().collection("product_files.files");

  // Idempotent retry after a successful finalization.
  if (manifest.metadata.status === "completed") {
    const current = await getDB()
      .collection(PRODUCTS_COLLECTION)
      .findOne({ _id: productDoc._id });
    return current;
  }

  // Claim finalization (conditional flip). A fresh "completing"
  // claim blocks concurrent completes; a stale one (crashed
  // finalizer) is reclaimed by matching its old timestamp.
  const now = new Date();
  let claimed = await files.findOneAndUpdate(
    {
      _id: manifest._id,
      "metadata.status": "uploading",
    },
    {
      $set: {
        "metadata.status": "completing",
        "metadata.finalizeStartedAt": now.toISOString(),
      },
    },
    { returnDocument: "after" }
  );
  let claimedDoc =
    claimed && typeof claimed === "object" && "value" in claimed ? claimed.value : claimed;
  if (!claimedDoc) {
    const fresh = await findManifest(sessionId);
    if (fresh?.metadata.status === "completed") {
      return getDB()
        .collection(PRODUCTS_COLLECTION)
        .findOne({ _id: productDoc._id });
    }
    const startedAt = new Date(fresh?.metadata.finalizeStartedAt || 0).getTime();
    if (!fresh || Date.now() - startedAt < FINALIZE_LEASE_MS) {
      throw httpError(409, "Upload finalization is already in progress");
    }
    claimed = await files.findOneAndUpdate(
      {
        _id: manifest._id,
        "metadata.status": "completing",
        "metadata.finalizeStartedAt": fresh.metadata.finalizeStartedAt,
      },
      {
        $set: {
          "metadata.status": "completing",
          "metadata.finalizeStartedAt": now.toISOString(),
        },
      },
      { returnDocument: "after" }
    );
    claimedDoc =
      claimed && typeof claimed === "object" && "value" in claimed ? claimed.value : claimed;
    if (!claimedDoc) {
      throw httpError(409, "Upload finalization is already in progress");
    }
  }

  const meta = claimedDoc.metadata;
  const bucket = getBucket();
  let assembledFileId = null;
  try {
    const chunks = await findChunks(sessionId);
    if (chunks.length !== meta.totalChunks) {
      throw httpError(
        400,
        `Upload incomplete: received ${chunks.length} of ${meta.totalChunks} chunks`
      );
    }
    let total = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      const expected =
        i < meta.totalChunks - 1
          ? meta.chunkSize
          : meta.sizeBytes - i * meta.chunkSize;
      if (chunk.metadata.index !== i || chunk.length !== expected) {
        throw httpError(400, "Upload chunks are incomplete or corrupted");
      }
      total += chunk.length;
    }
    if (total !== meta.sizeBytes) {
      throw httpError(400, "Upload size does not match the declared file size");
    }

    const sample = await readStreamHead(
      chunks[0]._id,
      meta.extension === ".txt" ? 8192 : 16
    );
    const validated = validateFileSample({
      sample,
      originalName: meta.originalName,
      mimeType: meta.mimeType,
      sizeBytes: total,
    });

    // Whole-file TXT validation across every chunk (streaming, so
    // multibyte sequences split over chunk/sample boundaries are
    // handled). Runs before any final file is created; on failure
    // the catch below releases the session with the product's
    // previous file untouched.
    if (validated.extension === ".txt") {
      const validator = createTxtStreamValidator();
      for (const chunk of chunks) {
        for await (const part of bucket.openDownloadStream(chunk._id)) {
          validator.push(part);
        }
      }
      validator.finish();
    }

    const storageFilename = `${productDoc._id}-${randomUUID()}${validated.extension}`;
    const uploadStream = bucket.openUploadStream(storageFilename, {
      contentType: validated.mimeType,
      metadata: { productId: String(productDoc._id), kind: "digital-product" },
    });
    assembledFileId = uploadStream.id;
    const finished = new Promise((resolve, reject) => {
      uploadStream.on("error", reject);
      uploadStream.on("finish", resolve);
    });
    for (const chunk of chunks) {
      await new Promise((resolve, reject) => {
        const readStream = bucket.openDownloadStream(chunk._id);
        readStream.on("error", reject);
        readStream.on("end", resolve);
        readStream.pipe(uploadStream, { end: false });
      });
    }
    uploadStream.end();
    await finished;

    const updated = await attachStoredFile(
      productDoc,
      { fileId: assembledFileId, sizeBytes: total, validated },
      { updateProductFileMetadata: updateMetadata }
    );

    await files.updateOne(
      { _id: claimedDoc._id },
      {
        $set: {
          "metadata.status": "completed",
          "metadata.finalFileId": String(assembledFileId),
          "metadata.completedAt": new Date().toISOString(),
        },
      }
    );
    for (const chunk of chunks) {
      await bucket.delete(chunk._id).catch(() => {});
    }
    return updated;
  } catch (err) {
    // Compensation: remove any partially assembled final file and
    // release the session back to "uploading" for a safe retry.
    // The product's previously attached file is never touched here.
    if (assembledFileId) {
      await bucket.delete(assembledFileId).catch(() => {});
    }
    await files
      .updateOne(
        { _id: claimedDoc._id, "metadata.status": "completing" },
        { $set: { "metadata.status": "uploading" } }
      )
      .catch(() => {});
    throw err;
  }
}

export async function abortUploadSession(productDoc, sellerId, sessionId) {
  const manifest = await loadSessionOr404(sessionId, {
    productId: productDoc._id,
    sellerId,
  });
  if (manifest.metadata.status === "completing") {
    throw httpError(409, "Upload finalization is in progress");
  }
  if (manifest.metadata.status === "completed") {
    throw httpError(409, "Upload already completed");
  }
  await deleteSessionFiles(manifest);
  return { sessionId, aborted: true };
}

async function defaultUpdateMetadata(productObjectId, setFields) {
  const db = getDB();
  const updated = await db
    .collection(PRODUCTS_COLLECTION)
    .findOneAndUpdate(
      { _id: productObjectId },
      { $set: setFields },
      { returnDocument: "after" }
    );
  const doc =
    updated && typeof updated === "object" && "value" in updated
      ? updated.value
      : updated;
  if (!doc) {
    throw httpError(404, "Product not found");
  }
  return doc;
}
