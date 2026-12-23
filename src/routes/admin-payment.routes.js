import { Router } from "express";

import { listAdminPayments } from "../controllers/admin-records.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyAdmin } from "../middleware/role.middleware.js";

const router = Router();

// Read-only admin payment/transaction views with safe validation
// details (verified PaymentIntent id for admins only; unpaid
// orders report a null transaction id — never invented).
router.use(verifyToken, verifyAdmin);

router.get("/", listAdminPayments);

export default router;
