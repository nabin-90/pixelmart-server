import { Router } from "express";

import {
  createReview,
  deleteMyReview,
  listFeaturedReviews,
  listMyReviews,
  updateMyReview,
} from "../controllers/review.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyBuyer } from "../middleware/role.middleware.js";

const router = Router();

// Public featured reviews (no auth) — registered before the
// authenticated routes; paths are static so ordering is explicit.
router.get("/featured", listFeaturedReviews);

router.use(verifyToken, verifyBuyer);

router.post("/", createReview);
router.get("/me", listMyReviews);
router.patch("/:id", updateMyReview);
router.delete("/:id", deleteMyReview);

export default router;
