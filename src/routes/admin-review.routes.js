import { Router } from "express";

import {
  listAdminReviews,
  removeAdminReview,
} from "../controllers/review.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyAdmin } from "../middleware/role.middleware.js";

const router = Router();

router.use(verifyToken, verifyAdmin);

router.get("/", listAdminReviews);
router.patch("/:id/remove", removeAdminReview);

export default router;
