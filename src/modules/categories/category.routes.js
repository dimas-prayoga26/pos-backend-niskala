const express = require("express");
const authenticate = require("../../shared/middleware/authenticate");
const { requireRole } = require("../../shared/middleware/authorize");
const { requireNumericId } = require("../../shared/middleware/validateParams");
const {
  addCategory,
  deleteCategory,
  getCategories,
  updateBestSellerGroups,
  updateStickerCategories,
  updateCategory,
  updateCategoryPositions,
} = require("./category.controller");

const router = express.Router();
const adminOnly = requireRole("admin", "Only admin can manage categories!");
// Kasir add categories too (Menu → Tambah Category); changing, moving or
// removing one stays with admins.
const staffOnly = requireRole(["admin", "cashier"], "Only admin or cashier can add categories!");

router.get("/", authenticate, getCategories);
router.post("/", authenticate, staffOnly, addCategory);
router.put("/positions", authenticate, adminOnly, updateCategoryPositions);
router.put("/best-seller-groups", authenticate, adminOnly, updateBestSellerGroups);
router.put("/sticker-categories", authenticate, adminOnly, updateStickerCategories);
router.put("/:id", authenticate, adminOnly, requireNumericId(), updateCategory);
router.delete("/:id", authenticate, adminOnly, requireNumericId(), deleteCategory);

module.exports = router;
