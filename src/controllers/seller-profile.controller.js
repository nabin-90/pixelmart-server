import * as sellerProfile from "../services/seller-profile.service.js";

// Public (unauthenticated) seller profile. Responses are built
// exclusively from the service allowlist serializer.
export async function getPublicSeller(req, res, next) {
  try {
    const profile = await sellerProfile.getPublicSellerProfile(req.params.id);
    res.status(200).json({
      success: true,
      message: "Seller profile fetched successfully",
      data: profile,
    });
  } catch (err) {
    next(err);
  }
}
