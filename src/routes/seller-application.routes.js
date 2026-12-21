import { Router } from "express";

import {
  getMySellerApplication,
  submitSellerApplication,
} from "../controllers/seller-application.controller.js";
import { verifyToken } from "../middleware/auth.middleware.js";
import { verifyBuyer } from "../middleware/role.middleware.js";

const router = Router();

// Submission is buyer-only. Reading your own latest application
// (/me) stays available to any authenticated, non-blocked user so a
// newly approved seller can still retrieve their approved
// application after signing in again — the lookup is always scoped
// to req.user.id in the service. /me is registered before any
// dynamic segment so it can never be captured as an id.
router.use(verifyToken);

router.post("/", verifyBuyer, submitSellerApplication);
router.get("/me", getMySellerApplication);

export default router;
