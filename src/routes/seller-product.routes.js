import { Router } from "express";

import {
  createSellerProduct,
  deleteSellerProduct,
  getSellerProduct,
  listSellerProducts,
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
router.get("/", listSellerProducts);
router.get("/:id", ownProduct, getSellerProduct);
router.patch("/:id", ownProduct, updateSellerProduct);
router.delete("/:id", ownProduct, deleteSellerProduct);

export default router;
