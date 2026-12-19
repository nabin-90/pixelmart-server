// Returns only the trusted, database-verified identity established
// by verifyToken — no email, no raw database record, no JWT internals.
export function getMe(req, res) {
  res.status(200).json({
    success: true,
    user: {
      id: req.user.id,
      role: req.user.role,
      status: req.user.status,
    },
  });
}
