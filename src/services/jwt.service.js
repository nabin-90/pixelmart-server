import { createRemoteJWKSet, jwtVerify } from "jose";

import { env } from "../config/env.js";

// Cached remote JWKS resolver, created once and reused for every
// verification. Keys are fetched from the Better Auth server's public
// JWKS endpoint; no private keys or secrets are involved on this side.
const JWKS = createRemoteJWKSet(
  new URL(`${env.betterAuthUrl}/api/auth/jwks`)
);

// Better Auth's JWT plugin issues EdDSA tokens (Ed25519 keys) by
// default, with issuer and audience set to its base URL. Verify the
// signature, issuer, audience, expiration, and algorithm. Throws on
// any invalid, expired, malformed, or unknown-key token — callers
// must treat a throw as "not authenticated" and never fall back to
// trusting an unverified payload.
export async function verifyJwtToken(token) {
  const { payload } = await jwtVerify(token, JWKS, {
    issuer: env.betterAuthUrl,
    audience: env.betterAuthUrl,
    algorithms: ["EdDSA"],
  });
  return payload;
}
