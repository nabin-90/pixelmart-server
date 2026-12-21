import { Router } from "express";

import {
  approveAdminSellerApplication,
  getAdminSellerApplication,
  listAdminSellerApplications,
  rejectAdminSellerApplication,
} from "../controllers/seller-application.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyAdmin } from "../middleware/role.middleware.js";

const router = Router();

router.use(verifyToken, verifyAdmin);

router.get("/", listAdminSellerApplications);
router.get("/:id", getAdminSellerApplication);
router.patch("/:id/approve", approveAdminSellerApplication);
router.patch("/:id/reject", rejectAdminSellerApplication);

export default router;
