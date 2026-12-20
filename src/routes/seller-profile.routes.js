import { Router } from "express";

import { getPublicSeller } from "../controllers/seller-profile.controller.js";

const router = Router();

// Public route: no auth middleware. Privacy is enforced by the
// service serializer allowlist, not by authentication.
router.get("/:id", getPublicSeller);

export default router;
