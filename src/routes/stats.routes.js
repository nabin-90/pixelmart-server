import { Router } from "express";

import {
  getAdminStats,
  getBuyerStats,
  getSellerStats,
} from "../controllers/stats.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import {
  verifyAdmin,
  verifyBuyer,
  verifySeller,
} from "../middleware/role.middleware.js";

const router = Router();

// Dashboard statistics, role-scoped. Identity is always the
// verified token user — no client-supplied ids are accepted.
router.get("/buyer", verifyToken, verifyBuyer, getBuyerStats);
router.get("/seller", verifyToken, verifySeller, getSellerStats);
router.get("/admin", verifyToken, verifyAdmin, getAdminStats);

export default router;
