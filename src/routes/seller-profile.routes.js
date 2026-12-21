import { Router } from "express";

import {
  getFeaturedSellers,
  getPublicSeller,
} from "../controllers/seller-profile.controller.js";

const router = Router();

// Public routes: no auth middleware. Privacy is enforced by the
// service serializer allowlist, not by authentication. The static
// /featured route must be registered before the dynamic /:id route.
router.get("/featured", getFeaturedSellers);
router.get("/:id", getPublicSeller);

export default router;
