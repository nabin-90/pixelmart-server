import { env } from "../config/env.js";
import * as payments from "../services/payment-webhook.service.js";
import { getStripeClient } from "../services/stripe.service.js";

// Stripe webhook endpoint. Authentication is the Stripe signature
// over the exact raw request body — there is intentionally no JWT
// auth here, and browser redirects/return URLs are never trusted.
// The route is mounted with express.raw() BEFORE the global JSON
// parser in app.js so req.body is the untouched Buffer.
export async function stripeWebhook(req, res, next) {
  try {
    const stripe = getStripeClient();
    const signature = req.headers["stripe-signature"];
    if (!stripe || !env.stripeWebhookSecret) {
      return res.status(503).json({
        success: false,
        message: "Payments are not configured",
      });
    }
    if (!signature || !Buffer.isBuffer(req.body)) {
      return res.status(400).json({
        success: false,
        message: "Invalid webhook signature",
      });
    }

    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        signature,
        env.stripeWebhookSecret
      );
    } catch {
      return res.status(400).json({
        success: false,
        message: "Invalid webhook signature",
      });
    }

    await payments.processStripeEvent(event);
    return res.status(200).json({ received: true });
  } catch (err) {
    // Database/processing failures surface as 500 so Stripe retries.
    return next(err);
  }
}
