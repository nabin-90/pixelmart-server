import { parsePaginationParams } from "../services/pagination.service.js";
import * as userManagement from "../services/user-management.service.js";

// Thin admin user controllers. All authorization (verifyToken +
// verifyAdmin) runs in the routes; identity comes only from
// req.user, established by verifyToken against the database.

export async function listAdminUsers(req, res, next) {
  try {
    const { page, pageSize } = parsePaginationParams(req.query);
    const { items, pagination } = await userManagement.listUsers({
      page,
      pageSize,
    });
    res.status(200).json({
      success: true,
      message: "Users fetched successfully",
      data: items,
      pagination,
    });
  } catch (err) {
    next(err);
  }
}

export async function getAdminUser(req, res, next) {
  try {
    const user = await userManagement.getUserById(req.params.id);
    res.status(200).json({
      success: true,
      message: "User fetched successfully",
      data: user,
    });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminUserRole(req, res, next) {
  try {
    const user = await userManagement.updateUserRole(
      req.user.id,
      req.params.id,
      req.body
    );
    res.status(200).json({
      success: true,
      message: "User role updated successfully",
      data: user,
    });
  } catch (err) {
    next(err);
  }
}

export async function blockAdminUser(req, res, next) {
  try {
    const user = await userManagement.blockUser(req.user.id, req.params.id);
    res.status(200).json({
      success: true,
      message: "User blocked successfully",
      data: user,
    });
  } catch (err) {
    next(err);
  }
}

export async function unblockAdminUser(req, res, next) {
  try {
    const user = await userManagement.unblockUser(req.user.id, req.params.id);
    res.status(200).json({
      success: true,
      message: "User unblocked successfully",
      data: user,
    });
  } catch (err) {
    next(err);
  }
}
