import { Router } from "express";

import {
  getAdminOrder,
  listAdminOrders,
} from "../controllers/admin-records.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyAdmin } from "../middleware/role.middleware.js";

const router = Router();

// Read-only admin order views. No endpoint here can mark an
// order paid — only the signature-verified Stripe webhook can.
router.use(verifyToken, verifyAdmin);

router.get("/", listAdminOrders);
router.get("/:id", getAdminOrder);

export default router;
