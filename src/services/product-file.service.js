import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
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
 * Validate an uploaded temp file against the extension/MIME/
 * signature allowlist. Returns the canonical metadata to persist.
 */
export async function validateDigitalFile({ tempPath, originalName, mimeType, sizeBytes }) {
  if (!tempPath || sizeBytes == null) {
    throw httpError(400, "A file is required");
  }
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
  if (mimeType && mimeType !== canonicalMime) {
    throw httpError(400, "File type does not match its extension");
  }

  const sample = await readSample(tempPath, extension === ".txt" ? 8192 : 16);
  if (!hasSignature(sample, extension)) {
    throw httpError(400, "File content does not match its type");
  }
  if (extension === ".txt") {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(sample);
    } catch {
      throw httpError(400, "File content does not match its type");
    }
  }

  return {
    extension,
    mimeType: canonicalMime,
    originalName: sanitizeOriginalName(originalName),
    sizeBytes,
  };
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
  const remove = deps.deleteStoredFile || deleteStoredFile;
  const updateProduct = deps.updateProductFileMetadata || defaultUpdateMetadata;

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
