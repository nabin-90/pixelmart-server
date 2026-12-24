import { unlink } from "node:fs/promises";

import * as categoryService from "../services/category.service.js";
import { parsePaginationParams } from "../services/pagination.service.js";
import * as products from "../services/product.service.js";
import * as productFiles from "../services/product-file.service.js";

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function sendError(res, statusCode, message) {
  return res.status(statusCode).json({ success: false, message });
}

function optionalQueryString(req, name) {
  const value = req.query[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw httpError(400, `${name} must be a single value`);
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseQueryNumber(raw, name) {
  if (raw === undefined) return undefined;
  if (!/^-?\d+(\.\d+)?$/.test(raw)) {
    throw httpError(400, `Invalid ${name} value`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw httpError(400, `Invalid ${name} value`);
  }
  return value;
}

// ---------- Seller ----------

export async function createSellerProduct(req, res, next) {
  try {
    const product = await products.createProduct(req.user.id, req.body);
    res.status(201).json({
      success: true,
      message: "Product created successfully",
      data: products.serializeProduct(product),
    });
  } catch (err) {
    next(err);
  }
}

export async function listSellerProducts(req, res, next) {
  try {
    const status = optionalQueryString(req, "status");
    const docs = await products.listSellerProducts(req.user.id, { status });
    res.status(200).json({
      success: true,
      message: "Products fetched successfully",
      data: docs.map(products.serializeProduct),
    });
  } catch (err) {
    next(err);
  }
}

export async function getSellerProduct(req, res, next) {
  try {
    const doc = await products.getProductById(req.params.id);
    res.status(200).json({
      success: true,
      message: "Product fetched successfully",
      data: products.serializeProduct(doc),
    });
  } catch (err) {
    next(err);
  }
}

export async function updateSellerProduct(req, res, next) {
  try {
    const doc = await products.updateProduct(req.params.id, req.body);
    res.status(200).json({
      success: true,
      message: "Product updated successfully",
      data: products.serializeProduct(doc),
    });
  } catch (err) {
    next(err);
  }
}

export async function uploadSellerProductFile(req, res, next) {
  const file = req.file;
  try {
    if (!file) {
      throw httpError(400, "A file is required");
    }
    const product = await products.getProductById(req.params.id);
    const updated = await productFiles.attachDigitalFile(product, {
      tempPath: file.path,
      originalName: file.originalname,
      mimeType: file.mimetype,
      sizeBytes: file.size,
    });
    res.status(200).json({
      success: true,
      message: "Digital file uploaded successfully",
      data: products.serializeProduct(updated),
    });
  } catch (err) {
    next(err);
  } finally {
    if (file?.path) {
      await unlink(file.path).catch(() => {});
    }
  }
}

// ---------- Chunked digital-file uploads ----------

export async function createSellerProductFileUpload(req, res, next) {
  try {
    const product = await products.getProductById(req.params.id);
    const session = await productFiles.createUploadSession(
      product,
      req.user.id,
      req.body
    );
    res.status(201).json({
      success: true,
      message: "Upload session created successfully",
      data: session,
    });
  } catch (err) {
    next(err);
  }
}

export async function getSellerProductFileUpload(req, res, next) {
  try {
    const product = await products.getProductById(req.params.id);
    const data = await productFiles.getUploadSessionStatus(
      product,
      req.user.id,
      req.params.sessionId
    );
    res.status(200).json({
      success: true,
      message: "Upload session fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}

export async function putSellerProductFileChunk(req, res, next) {
  try {
    const product = await products.getProductById(req.params.id);
    const index = Number(req.params.index);
    const data = await productFiles.putUploadChunk(
      product,
      req.user.id,
      req.params.sessionId,
      index,
      req.body
    );
    res.status(200).json({
      success: true,
      message: "Chunk received successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}

export async function completeSellerProductFileUpload(req, res, next) {
  try {
    const product = await products.getProductById(req.params.id);
    const updated = await productFiles.completeUploadSession(
      product,
      req.user.id,
      req.params.sessionId
    );
    res.status(200).json({
      success: true,
      message: "Digital file uploaded successfully",
      data: products.serializeProduct(updated),
    });
  } catch (err) {
    next(err);
  }
}

export async function abortSellerProductFileUpload(req, res, next) {
  try {
    const product = await products.getProductById(req.params.id);
    const data = await productFiles.abortUploadSession(
      product,
      req.user.id,
      req.params.sessionId
    );
    res.status(200).json({
      success: true,
      message: "Upload aborted successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}

export async function deleteSellerProduct(req, res, next) {
  try {
    const doc = await products.archiveProduct(req.params.id);
    res.status(200).json({
      success: true,
      message: "Product deleted successfully",
      data: products.serializeProduct(doc),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- Admin ----------

export async function listAdminProducts(req, res, next) {
  try {
    const status = optionalQueryString(req, "status");
    const docs = await products.listAdminProducts({ status });
    res.status(200).json({
      success: true,
      message: "Products fetched successfully",
      data: docs.map(products.serializeProduct),
    });
  } catch (err) {
    next(err);
  }
}

export async function approveAdminProduct(req, res, next) {
  try {
    const doc = await products.approveProduct(req.params.id);
    res.status(200).json({
      success: true,
      message: "Product approved successfully",
      data: products.serializeProduct(doc),
    });
  } catch (err) {
    next(err);
  }
}

export async function rejectAdminProduct(req, res, next) {
  try {
    const doc = await products.rejectProduct(req.params.id, req.body?.reason);
    res.status(200).json({
      success: true,
      message: "Product rejected successfully",
      data: products.serializeProduct(doc),
    });
  } catch (err) {
    next(err);
  }
}

export async function archiveAdminProduct(req, res, next) {
  try {
    const doc = await products.archiveProduct(req.params.id);
    res.status(200).json({
      success: true,
      message: "Product archived successfully",
      data: products.serializeProduct(doc),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- Public ----------

const VALID_SORTS = [
  "price-low-to-high",
  "price-high-to-low",
  "recently-added",
  "best-selling",
];

export async function listPublicProducts(req, res, next) {
  try {
    // Reject operator-style keys (e.g. "search[$ne]") outright; filters
    // are only ever built server-side from validated scalar params.
    for (const key of Object.keys(req.query)) {
      if (/[\[\]$]/.test(key)) {
        throw httpError(400, "Invalid query parameter");
      }
    }

    const search =
      optionalQueryString(req, "search") ?? optionalQueryString(req, "q");
    if (search && search.length > 200) {
      throw httpError(400, "search must be at most 200 characters");
    }

    let categoryId = optionalQueryString(req, "categoryId");
    if (categoryId && !products.isValidObjectId(categoryId)) {
      throw httpError(400, "Invalid categoryId value");
    }

    const categorySlug = optionalQueryString(req, "category");
    if (categorySlug) {
      const category = await categoryService.findCategoryBySlug(categorySlug);
      if (!category) {
        throw httpError(400, "Invalid category value");
      }
      const resolvedId = String(category._id);
      if (categoryId && categoryId !== resolvedId) {
        throw httpError(400, "Conflicting category filters");
      }
      categoryId = resolvedId;
    }

    const minPrice = parseQueryNumber(optionalQueryString(req, "minPrice"), "minPrice");
    const maxPrice = parseQueryNumber(optionalQueryString(req, "maxPrice"), "maxPrice");
    if (minPrice !== undefined && minPrice < 0) {
      throw httpError(400, "minPrice must be at least 0");
    }
    if (maxPrice !== undefined && maxPrice < 0) {
      throw httpError(400, "maxPrice must be at least 0");
    }
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
      throw httpError(400, "minPrice must be less than or equal to maxPrice");
    }

    const minRating = parseQueryNumber(optionalQueryString(req, "minRating"), "minRating");
    if (minRating !== undefined && (minRating < 0 || minRating > 5)) {
      throw httpError(400, "minRating must be between 0 and 5");
    }

    const fileTypeRaw = optionalQueryString(req, "fileType");
    const fileType = fileTypeRaw ? fileTypeRaw.toUpperCase() : undefined;

    const sortKey = optionalQueryString(req, "sort") ?? "recently-added";
    if (!VALID_SORTS.includes(sortKey)) {
      throw httpError(400, "Invalid sort value");
    }

    const { page, pageSize } = parsePaginationParams(req.query);

    const { items, pagination } = await products.listPublicProducts(
      {
        search,
        categoryId,
        minPrice,
        maxPrice,
        minRating,
        fileType,
        sortKey,
      },
      { page, pageSize }
    );

    res.status(200).json({
      success: true,
      message: "Products fetched successfully",
      data: items.map(products.serializePublicProduct),
      pagination,
    });
  } catch (err) {
    next(err);
  }
}

export async function listFeaturedProducts(req, res, next) {
  try {
    const docs = await products.listFeaturedProducts();
    res.status(200).json({
      success: true,
      message: "Featured products fetched successfully",
      data: docs.map(products.serializePublicProduct),
    });
  } catch (err) {
    next(err);
  }
}

export async function listTrendingProducts(req, res, next) {
  try {
    const docs = await products.listTrendingProducts();
    res.status(200).json({
      success: true,
      message: "Trending products fetched successfully",
      data: docs.map(products.serializePublicProduct),
    });
  } catch (err) {
    next(err);
  }
}

export async function getPublicProduct(req, res, next) {
  try {
    const doc = await products.getPublicProductById(req.params.id);
    res.status(200).json({
      success: true,
      message: "Product fetched successfully",
      data: products.serializePublicProduct(doc),
    });
  } catch (err) {
    next(err);
  }
}
