import { Router } from "express";

import {
  createSellerProduct,
  deleteSellerProduct,
  getSellerProduct,
  listSellerProducts,
  updateSellerProduct,
} from "../controllers/product.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyOwnership } from "../middleware/ownership.middleware.js";
import { verifySeller } from "../middleware/role.middleware.js";
import * as products from "../services/product.service.js";

const router = Router();

router.use(verifyToken, verifySeller);

const ownProduct = verifyOwnership((req) =>
  products.getProductOwnerId(req.params.id)
);

router.post("/", createSellerProduct);
router.get("/", listSellerProducts);
router.get("/:id", ownProduct, getSellerProduct);
router.patch("/:id", ownProduct, updateSellerProduct);
router.delete("/:id", ownProduct, deleteSellerProduct);

export default router;
