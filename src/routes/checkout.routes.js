import { Router } from "express";

import { createCheckout } from "../controllers/order.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyBuyer } from "../middleware/role.middleware.js";

const router = Router();

router.use(verifyToken, verifyBuyer);

router.post("/", createCheckout);

export default router;
