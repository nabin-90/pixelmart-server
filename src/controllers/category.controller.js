import * as categoryService from "../services/category.service.js";

export async function getCategories(req, res, next) {
  try {
    const categories = await categoryService.listActiveCategories();
    res.status(200).json({
      success: true,
      message: "Categories fetched successfully",
      data: categories,
    });
  } catch (err) {
    next(err);
  }
}
