const express = require("express");
const authenticate = require("../../shared/middleware/authenticate");
const { requireRole } = require("../../shared/middleware/authorize");
const { requireNumericId } = require("../../shared/middleware/validateParams");
const {
  addStockItem,
  deleteStockItem,
  getStockItemUsage,
  getStockItems,
  getStockLastUsed,
  getStockUsageHistory,
  updateStockCogs,
  updateStockItem,
  updateStockRecipeUse,
  updateStockUnit,
} = require("./stock.controller");
const {
  addSemiItem,
  deleteProduction,
  deleteSemiItem,
  deleteWaste,
  getProductions,
  getSemiItems,
  getSemiItemUsage,
  getWastes,
  recordProduction,
  recordWaste,
  saveStandard,
  updateSemiItem,
} = require("./semi.controller");
const {
  addSupplyItem,
  deleteSupplyItem,
  getSupplyItems,
  updateSupplyItem,
  updateSupplyStock,
} = require("./supply.controller");
const {
  deleteRawWaste,
  getWastePhoto,
  getWastes: getAllWastes,
  recordRawWaste,
} = require("./waste.controller");
const { deleteOpname, getOpnames, recordOpname } = require("./opname.controller");
// Buang sends its bukti foto as multipart, like bukti nota.
const { receivePurchaseReceipts } = require("../shopping/shopping.upload");

const router = express.Router();
const adminOnly = requireRole("admin", "Only admin can manage stock items!");
const staffOnly = requireRole(["admin", "cashier"], "Only admin or cashier can update stock!");

// Perlengkapan (stock_supply_items): peralatan, operasional, promosi.
router.get("/supply", authenticate, getSupplyItems);
router.post("/supply", authenticate, adminOnly, addSupplyItem);
router.put("/supply/:id", authenticate, adminOnly, requireNumericId(), updateSupplyItem);
router.delete("/supply/:id", authenticate, adminOnly, requireNumericId(), deleteSupplyItem);
router.patch("/supply/:id/stock", authenticate, requireNumericId(), staffOnly, updateSupplyStock);

// Bahan olahan (stock_semi_items) and their cooking ("Catat Masak").
router.get("/semi", authenticate, getSemiItems);
router.get("/semi/usage", authenticate, getSemiItemUsage);
router.post("/semi", authenticate, adminOnly, addSemiItem);
router.delete(
  "/semi/productions/:productionId",
  authenticate,
  adminOnly,
  requireNumericId({ param: "productionId" }),
  deleteProduction
);
// Kerugian: portions thrown away (history_stock_semi_wastes).
router.get("/semi/wastes", authenticate, getWastes);
router.delete(
  "/semi/wastes/:wasteId",
  authenticate,
  adminOnly,
  requireNumericId({ param: "wasteId" }),
  deleteWaste
);
router.post("/semi/:id/wastes", authenticate, requireNumericId(), staffOnly, receivePurchaseReceipts, recordWaste);
router.put("/semi/:id", authenticate, adminOnly, requireNumericId(), updateSemiItem);
router.delete("/semi/:id", authenticate, adminOnly, requireNumericId(), deleteSemiItem);
router.get("/semi/:id/productions", authenticate, requireNumericId(), getProductions);
router.post("/semi/:id/productions", authenticate, requireNumericId(), staffOnly, recordProduction);
// Catat Masak's default (takaran standar and porsi jadi), without cooking.
router.put("/semi/:id/standard", authenticate, requireNumericId(), staffOnly, saveStandard);

// Buang (Modul 3): Riwayat Kerugian of bahan baku and bahan olahan,
// bukti foto, and bahan baku thrown away (history_stock_raw_wastes).
router.get("/wastes", authenticate, getAllWastes);
router.get("/waste-photos/:kind/:id", authenticate, requireNumericId(), getWastePhoto);
router.delete(
  "/wastes/:wasteId",
  authenticate,
  adminOnly,
  requireNumericId({ param: "wasteId" }),
  deleteRawWaste
);
router.post("/:id/wastes", authenticate, requireNumericId(), staffOnly, receivePurchaseReceipts, recordRawWaste);

// Stock Opname (Penyesuaian Stok): physical counts of bahan baku and bahan
// olahan, the selisih kept as Selisih Opname.
router.get("/opnames", authenticate, getOpnames);
router.post("/opnames", authenticate, staffOnly, recordOpname);
router.delete(
  "/opnames/:kind/:opnameId",
  authenticate,
  adminOnly,
  requireNumericId({ param: "opnameId" }),
  deleteOpname
);

// Bahan baku (stock_raw_items).
router.get("/", authenticate, getStockItems);
router.get("/usage", authenticate, getStockItemUsage);
router.get("/usage/last", authenticate, getStockLastUsed);
router.get("/:id/usage-history", authenticate, requireNumericId(), getStockUsageHistory);
router.post("/", authenticate, adminOnly, addStockItem);
router.put("/:id", authenticate, adminOnly, requireNumericId(), updateStockItem);
router.delete("/:id", authenticate, adminOnly, requireNumericId(), deleteStockItem);
router.patch("/:id/cogs", authenticate, adminOnly, requireNumericId(), updateStockCogs);
router.patch("/:id/recipe-use", authenticate, adminOnly, requireNumericId(), updateStockRecipeUse);
router.patch("/:id/unit", authenticate, adminOnly, requireNumericId(), updateStockUnit);

module.exports = router;
