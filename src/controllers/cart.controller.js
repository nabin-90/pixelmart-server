import * as cart from "../services/cart.service.js";

// Thin cart controllers. Buyer identity comes only from req.user
// (established by verifyToken); cart contents and prices are always
// resolved server-side from the products collection.

export async function getCart(req, res, next) {
  try {
    const result = await cart.getCart(req.user.id);
    res.status(200).json({
      success: true,
      message: "Cart fetched successfully",
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function addCartItem(req, res, next) {
  try {
    const result = await cart.addCartItem(req.user.id, req.body);
    res.status(201).json({
      success: true,
      message: "Item added to cart successfully",
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function removeCartItem(req, res, next) {
  try {
    const result = await cart.removeCartItem(req.user.id, req.params.productId);
    res.status(200).json({
      success: true,
      message: "Item removed from cart successfully",
      data: result,
    });
  } catch (err) {
    next(err);
  }
}
