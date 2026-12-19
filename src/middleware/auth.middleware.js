import { verifyJwtToken } from "../services/jwt.service.js";
import { findUserById } from "../services/user.service.js";

const USER_ROLES = ["buyer", "seller", "admin"];

function reject(res, statusCode, message) {
  return res.status(statusCode).json({ success: false, message });
}

/**
 * Require a valid Better Auth JWT (Authorization: Bearer <token>).
 *
 * Flow: verify the signature/issuer/audience/expiry against the
 * remote JWKS first, then cross-check the token's identity claims
 * against the current database record. A valid signature is never
 * enough on its own — deleted users (401), role changes since
 * issuance (401), and blocked accounts (403) are all rejected here.
 * On success, trusted identity is attached as req.user and the
 * verified claims as req.auth. Identity fields in the request body,
 * query, or other headers are ignored entirely.
 */
export async function verifyToken(req, res, next) {
  const authorization =
    req.headers?.authorization ??
    (typeof req.get === "function" ? req.get("authorization") : undefined);

  if (!authorization || !authorization.startsWith("Bearer ")) {
    return reject(res, 401, "Authentication token is required");
  }

  const token = authorization.slice("Bearer ".length).trim();
  if (!token) {
    return reject(res, 401, "Authentication token is required");
  }

  let claims;
  try {
    claims = await verifyJwtToken(token);
  } catch {
    return reject(res, 401, "Invalid or expired token");
  }

  const userId = claims.sub ?? claims.id;
  if (!claims.sub || !claims.id || claims.sub !== claims.id) {
    return reject(res, 401, "Invalid or expired token");
  }

  if (!USER_ROLES.includes(claims.role)) {
    return reject(res, 401, "Invalid or expired token");
  }

  let currentUser;
  try {
    currentUser = await findUserById(userId);
  } catch {
    return reject(res, 503, "Authentication service unavailable");
  }

  if (!currentUser) {
    return reject(res, 401, "Invalid or expired token");
  }

  if (currentUser.role !== claims.role) {
    return reject(res, 401, "Invalid or expired token");
  }

  if (currentUser.status !== "active") {
    return reject(res, 403, "Account is blocked");
  }

  req.user = {
    id: currentUser.id,
    role: currentUser.role,
    status: currentUser.status,
  };
  req.auth = claims;
  return next();
}
