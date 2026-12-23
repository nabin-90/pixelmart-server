import { Router } from "express";

import { createRecommendations } from "../controllers/ai.controller.js";

const router = Router();

// Public product-discovery endpoint; no authentication (matches
// public browsing). The Gemini API key stays server-only.
router.post("/recommendations", createRecommendations);

export default router;
