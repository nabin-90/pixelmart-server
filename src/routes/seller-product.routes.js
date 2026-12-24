import { Router } from "express";

import express from "express";

import {
  abortSellerProductFileUpload,
  completeSellerProductFileUpload,
  createSellerProduct,
  createSellerProductFileUpload,
  deleteSellerProduct,
  getSellerProduct,
  getSellerProductFileUpload,
  listSellerProducts,
  putSellerProductFileChunk,
  updateSellerProduct,
  uploadSellerProductFile,
} from "../controllers/product.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { uploadProductFile } from "../middleware/product-file-upload.middleware.js";
import { verifyOwnership } from "../middleware/ownership.middleware.js";
import { verifySeller } from "../middleware/role.middleware.js";
import * as products from "../services/product.service.js";

const router = Router();

router.use(verifyToken, verifySeller);

const ownProduct = verifyOwnership((req) =>
  products.getProductOwnerId(req.params.id)
);

router.post("/", createSellerProduct);
router.post("/:id/file", ownProduct, uploadProductFile, uploadSellerProductFile);
// Chunked uploads (Vercel-safe): 3MiB raw chunks stored as temp
// GridFS files in the existing bucket until finalization. The raw
// parser is route-scoped so the global JSON parser never sees
// binary bodies; 4mb limit stays under Vercel's ~4.5MB cap.
router.post("/:id/file-uploads", ownProduct, createSellerProductFileUpload);
router.get("/:id/file-uploads/:sessionId", ownProduct, getSellerProductFileUpload);
router.put(
  "/:id/file-uploads/:sessionId/chunks/:index",
  ownProduct,
  express.raw({ type: "application/octet-stream", limit: "4mb" }),
  putSellerProductFileChunk
);
router.post(
  "/:id/file-uploads/:sessionId/complete",
  ownProduct,
  completeSellerProductFileUpload
);
router.delete(
  "/:id/file-uploads/:sessionId",
  ownProduct,
  abortSellerProductFileUpload
);
router.get("/", listSellerProducts);
router.get("/:id", ownProduct, getSellerProduct);
router.patch("/:id", ownProduct, updateSellerProduct);
router.delete("/:id", ownProduct, deleteSellerProduct);

export default router;
