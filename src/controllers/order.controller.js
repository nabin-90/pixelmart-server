import * as checkout from "../services/checkout.service.js";

// Thin checkout/order controllers. Buyer identity comes only from
// req.user (verified token + database record); prices are always
// recomputed server-side from current product data.

export async function createCheckout(req, res, next) {
  try {
    const { order, created } = await checkout.checkout(
      req.user.id,
      req.body
    );
    res.status(created ? 201 : 200).json({
      success: true,
      message: "Order created successfully",
      data: order,
    });
  } catch (err) {
    next(err);
  }
}

export async function createCheckoutSession(req, res, next) {
  try {
    const result = await checkout.createCheckoutSession(
      req.user.id,
      req.params.id
    );
    res.status(200).json({
      success: true,
      message: result.paid
        ? "Order is already paid"
        : "Checkout session created successfully",
      data: { url: result.url, order: result.order },
    });
  } catch (err) {
    next(err);
  }
}

export async function listMyOrders(req, res, next) {
  try {
    const orders = await checkout.listMyOrders(req.user.id);
    res.status(200).json({
      success: true,
      message: "Orders fetched successfully",
      data: orders,
    });
  } catch (err) {
    next(err);
  }
}

export async function getMyOrder(req, res, next) {
  try {
    const order = await checkout.getMyOrder(req.user.id, req.params.id);
    res.status(200).json({
      success: true,
      message: "Order fetched successfully",
      data: order,
    });
  } catch (err) {
    next(err);
  }
}
