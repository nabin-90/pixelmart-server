import { Router } from "express";

import {
  addCartItem,
  getCart,
  removeCartItem,
} from "../controllers/cart.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyBuyer } from "../middleware/role.middleware.js";

const router = Router();

router.use(verifyToken, verifyBuyer);

router.get("/", getCart);
router.post("/items", addCartItem);
router.delete("/items/:productId", removeCartItem);

export default router;
