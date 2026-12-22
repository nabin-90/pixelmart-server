import express, { Router } from "express";

import { stripeWebhook } from "../controllers/stripe-webhook.controller.js";

const router = Router();

// Mounted in app.js BEFORE the global express.json() parser. The
// route-scoped raw parser preserves the exact payload bytes that
// Stripe signature verification requires.
router.post(
  "/webhook",
  express.raw({ type: "application/json", limit: "100kb" }),
  stripeWebhook
);

export default router;
