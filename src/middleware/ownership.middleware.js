// Reusable ownership guard factory.
//
// Usage:
//   app.use("/resource/:id", verifyOwnership(async (req) => {
//     const resource = await loadResource(req.params.id);
//     return resource ? resource.ownerId : null;
//   }));
//
// The resolver must return the resource owner's id, or null when the
// resource does not exist. It must derive the owner from the stored
// resource — never from a client-provided owner id. Admins bypass
// the ownership comparison. Missing resource -> 404, mismatch -> 403.
// Resolver errors are forwarded to the error handler via next(err).
export function verifyOwnership(resolveOwnerId) {
  if (typeof resolveOwnerId !== "function") {
    throw new Error("verifyOwnership requires an async resolver function");
  }

  return async function ownershipGuard(req, res, next) {
    try {
      const ownerId = await resolveOwnerId(req);

      if (ownerId == null) {
        return res.status(404).json({
          success: false,
          message: "Resource not found",
        });
      }

      if (req.user?.role === "admin") {
        return next();
      }

      if (!req.user?.id || String(ownerId) !== String(req.user.id)) {
        return res.status(403).json({
          success: false,
          message: "You do not have access to this resource",
        });
      }

      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export default verifyOwnership;
