import { Router } from "express";

import {
  blockAdminUser,
  getAdminUser,
  listAdminUsers,
  unblockAdminUser,
  updateAdminUserRole,
} from "../controllers/admin-user.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyAdmin } from "../middleware/role.middleware.js";

const router = Router();

router.use(verifyToken, verifyAdmin);

router.get("/", listAdminUsers);
router.get("/:id", getAdminUser);
router.patch("/:id/role", updateAdminUserRole);
router.patch("/:id/block", blockAdminUser);
router.patch("/:id/unblock", unblockAdminUser);

export default router;
