import { Router } from "express";

import {
  createCheckoutSession,
  downloadOrderItem,
  getMyOrder,
  listMyOrders,
} from "../controllers/order.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyBuyer } from "../middleware/role.middleware.js";

const router = Router();

router.use(verifyToken, verifyBuyer);

router.get("/", listMyOrders);
router.post("/:id/checkout-session", createCheckoutSession);
router.get("/:orderId/download/:productId", downloadOrderItem);
router.get("/:id", getMyOrder);

export default router;
