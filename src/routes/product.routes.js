import { Router } from "express";

import {
  getPublicProduct,
  listFeaturedProducts,
  listPublicProducts,
  listTrendingProducts,
} from "../controllers/product.controller.js";
import { listProductReviews } from "../controllers/review.controller.js";

const router = Router();

// Static sub-paths must be registered before "/:id".
router.get("/featured", listFeaturedProducts);
router.get("/trending", listTrendingProducts);
router.get("/:id/reviews", listProductReviews);
router.get("/:id", getPublicProduct);
router.get("/", listPublicProducts);

export default router;
