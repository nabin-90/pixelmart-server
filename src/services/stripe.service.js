import Stripe from "stripe";

import { env } from "../config/env.js";

// Lazy, test-injectable Stripe client factory. The real client is
// constructed on first use from the server-only STRIPE_SECRET_KEY;
// when it is absent (or a live-mode key is supplied outside
// production), getStripeClient() returns null and payment endpoints
// respond 503 instead of failing server boot. Tests inject a fake
// client via setStripeClientForTesting so no network or real keys
// are ever involved.

let realClient = null;
let injectedClient = undefined; // undefined = not injected

export function setStripeClientForTesting(clientOrUndefined) {
  injectedClient = clientOrUndefined;
  if (clientOrUndefined === undefined) {
    realClient = null;
  }
}

export function isStripeConfigured() {
  return getStripeClient() !== null;
}

export function getStripeClient() {
  if (injectedClient !== undefined) {
    return injectedClient;
  }
  if (realClient) return realClient;

  const secretKey = env.stripeSecretKey;
  if (!secretKey) return null;

  // Test mode only outside production: refuse live keys in dev/test.
  const isTestKey = secretKey.startsWith("sk_test_");
  if (!isTestKey && env.nodeEnv !== "production") {
    return null;
  }

  realClient = new Stripe(secretKey);
  return realClient;
}
