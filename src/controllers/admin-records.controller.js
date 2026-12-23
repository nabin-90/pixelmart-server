import * as records from "../services/admin-records.service.js";

// Thin admin order/payment record controllers (read-only). There
// is deliberately no controller here that can mark an order paid.

export async function listAdminOrders(req, res, next) {
  try {
    const data = await records.listAdminOrders({
      search: req.query.search,
      status: req.query.status,
    });
    res.status(200).json({
      success: true,
      message: "Admin orders fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}

export async function getAdminOrder(req, res, next) {
  try {
    const data = await records.getAdminOrder(req.params.id);
    res.status(200).json({
      success: true,
      message: "Admin order fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}

export async function listAdminPayments(req, res, next) {
  try {
    const data = await records.listAdminPayments({
      search: req.query.search,
      status: req.query.status,
    });
    res.status(200).json({
      success: true,
      message: "Admin payments fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}
