import { Router } from "express";

import {
  approveAdminProduct,
  archiveAdminProduct,
  deleteSellerProduct,
  listAdminProducts,
  rejectAdminProduct,
} from "../controllers/product.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyAdmin } from "../middleware/role.middleware.js";

const router = Router();

router.use(verifyToken, verifyAdmin);

router.get("/", listAdminProducts);
router.patch("/:id/approve", approveAdminProduct);
router.patch("/:id/reject", rejectAdminProduct);
router.patch("/:id/archive", archiveAdminProduct);
// Safe delete = archive (record retained, never publicly visible).
router.delete("/:id", deleteSellerProduct);

export default router;
