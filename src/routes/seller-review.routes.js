import { Router } from "express";

import { listSellerReviews } from "../controllers/review.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifySeller } from "../middleware/role.middleware.js";

const router = Router();

// Read-only seller view of reviews on the seller's own products.
// No seller write endpoints exist by design.
router.use(verifyToken, verifySeller);

router.get("/", listSellerReviews);

export default router;
