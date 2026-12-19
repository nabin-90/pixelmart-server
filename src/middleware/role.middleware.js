// Role guards. Each reads ONLY the role established by verifyToken
// (req.user.role) — never roles supplied via body, query, params, or
// headers — and grants access to exactly one role (no silent
// cross-role grants). Insufficient role -> 403.

function requireExactRole(role, message) {
  return function roleGuard(req, res, next) {
    if (req.user?.role !== role) {
      return res.status(403).json({ success: false, message });
    }
    return next();
  };
}

export const verifyAdmin = requireExactRole(
  "admin",
  "Admin access required"
);

export const verifySeller = requireExactRole(
  "seller",
  "Seller access required"
);

export const verifyBuyer = requireExactRole(
  "buyer",
  "Buyer access required"
);
