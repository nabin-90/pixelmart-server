import * as applications from "../services/seller-application.service.js";

// Thin seller-application controllers. Identity always comes from
// req.user (established by verifyToken against the database) —
// applicant/reviewer ids in the request body are never trusted.

// ---------- Buyer (own application) ----------

export async function submitSellerApplication(req, res, next) {
  try {
    const application = await applications.submitApplication(
      req.user.id,
      req.body
    );
    res.status(201).json({
      success: true,
      message: "Seller application submitted successfully",
      data: application,
    });
  } catch (err) {
    next(err);
  }
}

export async function getMySellerApplication(req, res, next) {
  try {
    const application = await applications.getMyLatestApplication(req.user.id);
    res.status(200).json({
      success: true,
      message: "Seller application fetched successfully",
      data: application,
    });
  } catch (err) {
    next(err);
  }
}

// ---------- Admin ----------

function optionalQueryString(req, name) {
  const value = req.query[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    const err = new Error(`${name} must be a single value`);
    err.statusCode = 400;
    throw err;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

export async function listAdminSellerApplications(req, res, next) {
  try {
    const status = optionalQueryString(req, "status");
    const list = await applications.listApplications({ status });
    res.status(200).json({
      success: true,
      message: "Seller applications fetched successfully",
      data: list,
    });
  } catch (err) {
    next(err);
  }
}

export async function getAdminSellerApplication(req, res, next) {
  try {
    const application = await applications.getApplicationById(req.params.id);
    res.status(200).json({
      success: true,
      message: "Seller application fetched successfully",
      data: application,
    });
  } catch (err) {
    next(err);
  }
}

export async function approveAdminSellerApplication(req, res, next) {
  try {
    const application = await applications.approveApplication(
      req.user.id,
      req.params.id,
      req.body
    );
    res.status(200).json({
      success: true,
      message: "Seller application approved successfully",
      data: application,
    });
  } catch (err) {
    next(err);
  }
}

export async function rejectAdminSellerApplication(req, res, next) {
  try {
    const application = await applications.rejectApplication(
      req.user.id,
      req.params.id,
      req.body
    );
    res.status(200).json({
      success: true,
      message: "Seller application rejected successfully",
      data: application,
    });
  } catch (err) {
    next(err);
  }
}
