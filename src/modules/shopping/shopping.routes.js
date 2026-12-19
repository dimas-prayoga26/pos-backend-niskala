const express = require("express");
const authenticate = require("../../shared/middleware/authenticate");
const { requireRole } = require("../../shared/middleware/authorize");
const { requireNumericId } = require("../../shared/middleware/validateParams");
const {
  addPurchaseAttachments,
  addSupplyPurchaseAttachments,
  createPurchase,
  createSupplier,
  createSupplyPurchase,
  deleteBelanjaNota,
  deletePurchaseAttachment,
  deletePurchaseDraft,
  deletePurchaseItem,
  deleteSupplier,
  deleteSupplyPurchaseAttachment,
  deleteSupplyPurchaseDraft,
  deleteSupplyPurchaseItem,
  getMerks,
  getPurchaseAttachment,
  getPurchaseDrafts,
  getBelanjaNotas,
  getPurchaseNotas,
  getPurchases,
  getSupplyPurchaseAttachment,
  getSupplyPurchaseDrafts,
  getSupplyPurchaseNotas,
  getSupplyPurchases,
  getShoppingActivityLogs,
  getShoppingSummary,
  getSuppliers,
  updateBelanjaNota,
  updatePurchaseDraft,
  updatePurchaseItem,
  updateSupplier,
  updateSupplyPurchaseDraft,
  updateSupplyPurchaseItem,
} = require("./shopping.controller");
const { receivePurchaseReceipts } = require("./shopping.upload");

const router = express.Router();
const adminOnly = requireRole("admin", "Hanya admin yang bisa membuka Pengeluaran.");

router.use(authenticate);
// The Merk column of Stok Bahan, which kasir open too.
router.get("/merks", getMerks);

// Everything else is the Pengeluaran page: admins only.
router.use(adminOnly);
router.get("/suppliers", getSuppliers);
// Summary cards of the Belanja page (?from=&to=).
router.get("/summary", getShoppingSummary);
// History: the activity log of every purchase line.
router.get("/activity-logs", getShoppingActivityLogs);
router.post("/suppliers", createSupplier);
router.put("/suppliers/:id", updateSupplier);
router.delete("/suppliers/:id", requireNumericId(), deleteSupplier);

// Semua: posted nota of both kinds, one struk per belanja. Ubah and Hapus take
// a posted nota of either kind (raw or supply).
router.get("/belanja-notas", getBelanjaNotas);
router.patch("/belanja-notas/:kind/:id", requireNumericId(), updateBelanjaNota);
router.delete("/belanja-notas/:kind/:id", requireNumericId(), deleteBelanjaNota);

// Belanja bahan baku (stock_raw_items).
router.get("/purchases", getPurchases);
router.get("/purchases/notas", getPurchaseNotas);
router.get("/purchases/drafts", getPurchaseDrafts);
router.post("/purchases", createPurchase);
router.put("/purchases/:id", requireNumericId(), updatePurchaseDraft);
router.delete("/purchases/:id", requireNumericId(), deletePurchaseDraft);
// The role check runs before multer so rejected uploads are never read.
router.post("/purchases/:id/attachments", requireNumericId(), receivePurchaseReceipts, addPurchaseAttachments);
router.get("/purchase-attachments/:id", requireNumericId(), getPurchaseAttachment);
router.delete("/purchase-attachments/:id", requireNumericId(), deletePurchaseAttachment);
router.put("/purchase-items/:id", updatePurchaseItem);
router.delete("/purchase-items/:id", deletePurchaseItem);

// Belanja lainnya (stock_supply_items): peralatan, perlengkapan, promosi, lain-lain.
// GET takes ?category= for the Belanja tabs.
router.get("/supply-purchases", getSupplyPurchases);
router.get("/supply-purchases/notas", getSupplyPurchaseNotas);
router.get("/supply-purchases/drafts", getSupplyPurchaseDrafts);
router.post("/supply-purchases", createSupplyPurchase);
router.put("/supply-purchases/:id", requireNumericId(), updateSupplyPurchaseDraft);
router.delete("/supply-purchases/:id", requireNumericId(), deleteSupplyPurchaseDraft);
router.post("/supply-purchases/:id/attachments", requireNumericId(), receivePurchaseReceipts, addSupplyPurchaseAttachments);
router.get("/supply-purchase-attachments/:id", requireNumericId(), getSupplyPurchaseAttachment);
router.delete("/supply-purchase-attachments/:id", requireNumericId(), deleteSupplyPurchaseAttachment);
router.put("/supply-purchase-items/:id", requireNumericId(), updateSupplyPurchaseItem);
router.delete("/supply-purchase-items/:id", requireNumericId(), deleteSupplyPurchaseItem);

module.exports = router;
