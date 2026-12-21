import { Router } from "express";

import {
  getMySellerApplication,
  submitSellerApplication,
} from "../controllers/seller-application.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyBuyer } from "../middleware/role.middleware.js";

const router = Router();

// Buyer-only application routes. /me is registered before any
// dynamic segment so it can never be captured as an id.
router.use(verifyToken, verifyBuyer);

router.post("/", submitSellerApplication);
router.get("/me", getMySellerApplication);

export default router;
