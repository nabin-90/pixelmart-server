import * as stats from "../services/stats.service.js";

// Thin dashboard-statistics controllers. Identity comes only from
// req.user (verified token + database record); statistics are
// always scoped server-side to that identity.

export async function getBuyerStats(req, res, next) {
  try {
    const data = await stats.getBuyerStats(req.user.id);
    res.status(200).json({
      success: true,
      message: "Buyer statistics fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}

export async function getSellerStats(req, res, next) {
  try {
    const data = await stats.getSellerStats(req.user.id);
    res.status(200).json({
      success: true,
      message: "Seller statistics fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}

export async function getAdminStats(req, res, next) {
  try {
    const data = await stats.getAdminStats();
    res.status(200).json({
      success: true,
      message: "Admin statistics fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}
