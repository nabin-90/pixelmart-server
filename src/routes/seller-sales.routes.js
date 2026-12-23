import { Router } from "express";

import {
  getSellerEarnings,
  listSellerSales,
} from "../controllers/sales.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifySeller } from "../middleware/role.middleware.js";

const router = Router();

// Mounted at /api/seller. Read-only seller sales & earnings from
// verified paid order snapshots (own items only).
router.use(verifyToken, verifySeller);

router.get("/sales", listSellerSales);
router.get("/earnings", getSellerEarnings);

export default router;
