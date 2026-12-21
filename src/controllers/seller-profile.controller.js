import * as sellerProfile from "../services/seller-profile.service.js";

// Public (unauthenticated) featured sellers (max 4 eligible).
export async function getFeaturedSellers(req, res, next) {
  try {
    const sellers = await sellerProfile.getFeaturedSellers();
    res.status(200).json({
      success: true,
      message: "Featured sellers fetched successfully",
      data: sellers,
    });
  } catch (err) {
    next(err);
  }
}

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
