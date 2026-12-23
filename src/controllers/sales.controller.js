import * as sales from "../services/sales.service.js";

// Thin seller sales/earnings controllers. Identity comes only
// from req.user (verified token + database record); all queries
// are scoped to that seller server-side.

export async function listSellerSales(req, res, next) {
  try {
    const data = await sales.listSellerSales(req.user.id);
    res.status(200).json({
      success: true,
      message: "Seller sales fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}

export async function getSellerEarnings(req, res, next) {
  try {
    const data = await sales.getSellerEarnings(req.user.id);
    res.status(200).json({
      success: true,
      message: "Seller earnings fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}
