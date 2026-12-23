import * as reviews from "../services/review.service.js";

// Thin review controllers. Buyer/seller identity comes only from
// req.user (verified token + database record); eligibility is
// always re-derived server-side from paid order snapshots.

// ---------- Buyer ----------

export async function createReview(req, res, next) {
  try {
    const review = await reviews.createReview(req.user.id, req.body);
    res.status(201).json({
      success: true,
      message: "Review created successfully",
      data: review,
    });
  } catch (err) {
    next(err);
  }
}

export async function listMyReviews(req, res, next) {
  try {
    const list = await reviews.listMyReviews(req.user.id);
    res.status(200).json({
      success: true,
      message: "Reviews fetched successfully",
      data: list,
    });
  } catch (err) {
    next(err);
  }
}

export async function updateMyReview(req, res, next) {
  try {
    const review = await reviews.updateMyReview(req.user.id, req.params.id, req.body);
    res.status(200).json({
      success: true,
      message: "Review updated successfully",
      data: review,
    });
  } catch (err) {
    next(err);
  }
}

export async function deleteMyReview(req, res, next) {
  try {
    const result = await reviews.deleteMyReview(req.user.id, req.params.id);
    res.status(200).json({
      success: true,
      message: "Review deleted successfully",
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

// ---------- Public ----------

export async function listProductReviews(req, res, next) {
  try {
    const list = await reviews.listProductReviews(req.params.id);
    res.status(200).json({
      success: true,
      message: "Reviews fetched successfully",
      data: list,
    });
  } catch (err) {
    next(err);
  }
}

export async function listFeaturedReviews(req, res, next) {
  try {
    const list = await reviews.listFeaturedReviews();
    res.status(200).json({
      success: true,
      message: "Featured reviews fetched successfully",
      data: list,
    });
  } catch (err) {
    next(err);
  }
}

// ---------- Seller (read-only) ----------

export async function listSellerReviews(req, res, next) {
  try {
    const list = await reviews.listSellerReviews(req.user.id, {
      productId: req.query.productId,
      rating: req.query.rating,
    });
    res.status(200).json({
      success: true,
      message: "Reviews fetched successfully",
      data: list,
    });
  } catch (err) {
    next(err);
  }
}

// ---------- Admin ----------

export async function listAdminReviews(req, res, next) {
  try {
    const list = await reviews.listAdminReviews({
      productId: req.query.productId,
      rating: req.query.rating,
      removed: req.query.removed,
    });
    res.status(200).json({
      success: true,
      message: "Reviews fetched successfully",
      data: list,
    });
  } catch (err) {
    next(err);
  }
}

export async function removeAdminReview(req, res, next) {
  try {
    const review = await reviews.removeReview(req.user.id, req.params.id, req.body);
    res.status(200).json({
      success: true,
      message: "Review removed successfully",
      data: review,
    });
  } catch (err) {
    next(err);
  }
}
