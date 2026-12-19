const { emitRealtimeEvent } = require("../../infrastructure/realtime/socket");
const asyncHandler = require("../../shared/http/asyncHandler");
const attachments = require("./shopping.attachments");
const shopping = require("./shopping.service");
const supplyShopping = require("./shopping.supply");
const shoppingLogs = require("./shopping.logs");
const shoppingSummary = require("./shopping.summary");
const { createBelanjaHistory } = require("./shopping.belanja");

const belanjaHistory = createBelanjaHistory([shopping.notaEngine, supplyShopping.notaEngine]);

const getSuppliers = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await shopping.suppliers() });
});

// Merk for the lines of Tambah Belanja; new ones are created with the nota.
const getMerks = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await shopping.merks() });
});

// The summary cards of the Belanja page for ?from=&to=.
const getShoppingSummary = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await shoppingSummary.summary(req.query) });
});

// The Semua history: posted nota of both kinds, one struk per belanja
// (?page=&search=&from=&to=&pageSize=).
const getBelanjaNotas = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await belanjaHistory.listPosted(req.query) });
});

// Ubah of a posted nota: its tanggal, toko, sumber pembayaran or catatan. Both
// nota of one struk change together.
const updateBelanjaNota = asyncHandler(async (req, res) => {
  const data = await belanjaHistory.correctNota(req.params.kind, req.params.id, req.body, req.user);
  emitRealtimeEvent("shopping:changed", { action: "nota-updated" });
  res.json({ success: true, data });
});

// Hapus of a posted nota; ?struk=1 takes the other nota of its struk along.
const deleteBelanjaNota = asyncHandler(async (req, res) => {
  const { kind, id } = req.params;
  const data = await belanjaHistory.removeNota(kind, id, { wholeStruk: req.query.struk === "1" }, req.user);
  emitRealtimeEvent("stock:changed", { action: "nota-deleted" });
  emitRealtimeEvent("shopping:changed", { action: "nota-deleted" });
  res.json({ success: true, data });
});

// History button of the Belanja page (admins): every line created, changed
// or deleted, newest first, 10 a page (?page=&action=&search=).
const getShoppingActivityLogs = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await shoppingLogs.activityLogs(req.query) });
});

// Explicit saves from Settings; the shopping form keeps new names local until purchase save.
const createSupplier = asyncHandler(async (req, res) => {
  const data = await shopping.saveSupplier({ name: req.body?.name });
  emitRealtimeEvent("shopping:changed", { action: "supplier-created" });
  res.status(201).json({ success: true, data });
});

const updateSupplier = asyncHandler(async (req, res) => {
  const data = await shopping.saveSupplier({ id: req.params.id, name: req.body?.name });
  emitRealtimeEvent("shopping:changed", { action: "supplier-updated" });
  res.json({ success: true, data });
});

// Refused (409) while any nota uses the suplier.
const deleteSupplier = asyncHandler(async (req, res) => {
  const data = await shopping.removeSupplier(req.params.id);
  emitRealtimeEvent("shopping:changed", { action: "supplier-deleted" });
  res.json({ success: true, message: `Suplier ${data.name} dihapus.`, data });
});

const notifyNota = (prefix, action, movedStock) => {
  if (movedStock) {
    emitRealtimeEvent("stock:changed", { action: `${prefix}-${action === "created" ? "received" : action}` });
  }
  emitRealtimeEvent("shopping:changed", { action: `${prefix}-${action}` });
};

// Handlers for one kind of nota (belanja bahan baku or lainnya).
const notaHandlers = (service, prefix) => ({
  list: asyncHandler(async (req, res) => {
    res.json({ success: true, data: await service.list(req.query) });
  }),
  // The "Per Nota" history: posted nota with all their lines.
  listNotas: asyncHandler(async (req, res) => {
    res.json({ success: true, data: await service.listNotas(req.query) });
  }),
  listDrafts: asyncHandler(async (req, res) => {
    res.json({ success: true, data: await service.listDrafts() });
  }),
  // A replayed request (same requestId and payload) returns 200 without side effects.
  create: asyncHandler(async (req, res) => {
    const data = await service.save(req.body, req.user);
    if (!data.duplicate) notifyNota(prefix, "created", data.status === "posted");
    res.status(data.duplicate ? 200 : 201).json({ success: true, data });
  }),
  updateDraft: asyncHandler(async (req, res) => {
    const data = await service.updateDraft(req.params.id, req.body, req.user);
    notifyNota(prefix, data.status === "posted" ? "posted" : "draft-updated", data.status === "posted");
    res.json({ success: true, data });
  }),
  removeDraft: asyncHandler(async (req, res) => {
    const data = await service.removeDraft(req.params.id);
    notifyNota(prefix, "draft-deleted", false);
    res.json({ success: true, data });
  }),
  updateItem: asyncHandler(async (req, res) => {
    const data = await service.updateItem(req.params.id, req.body, req.user);
    notifyNota(prefix, "item-updated", true);
    res.json({ success: true, data });
  }),
  deleteItem: asyncHandler(async (req, res) => {
    const data = await service.deleteItem(req.params.id, req.user);
    notifyNota(prefix, "item-deleted", true);
    res.json({ success: true, data });
  }),
});
const raw = notaHandlers(shopping, "purchase");
const supply = notaHandlers(supplyShopping, "supply-purchase");

// Bukti nota handlers for one kind of nota.
const receiptHandlers = (receipts) => ({
  add: asyncHandler(async (req, res) => {
    const data = await receipts.add(req.params.id, req.files, req.user?.id);
    emitRealtimeEvent("shopping:changed", { action: "purchase-attachments-added" });
    res.status(201).json({ success: true, data });
  }),
  // Served inline to admins only; the photo never changes, so the
  // browser may cache it privately.
  get: asyncHandler(async (req, res) => {
    const attachment = await receipts.find(req.params.id);
    res.set({
      "Cache-Control": "private, max-age=86400",
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
    });
    res.type(attachment.mimeType);
    res.sendFile(attachment.filePath, (error) => {
      if (error && !res.headersSent) {
        res.status(404).json({ status: 404, message: "File bukti nota tidak ditemukan." });
      }
    });
  }),
  remove: asyncHandler(async (req, res) => {
    const data = await receipts.remove(req.params.id);
    emitRealtimeEvent("shopping:changed", { action: "purchase-attachment-deleted" });
    res.json({ success: true, data });
  }),
});
const rawReceipts = receiptHandlers(attachments);
const supplyReceipts = receiptHandlers(attachments.supply);

module.exports = {
  addPurchaseAttachments: rawReceipts.add,
  addSupplyPurchaseAttachments: supplyReceipts.add,
  createPurchase: raw.create,
  createSupplier,
  createSupplyPurchase: supply.create,
  deleteBelanjaNota,
  deletePurchaseAttachment: rawReceipts.remove,
  deletePurchaseDraft: raw.removeDraft,
  deletePurchaseItem: raw.deleteItem,
  deleteSupplier,
  deleteSupplyPurchaseAttachment: supplyReceipts.remove,
  deleteSupplyPurchaseDraft: supply.removeDraft,
  deleteSupplyPurchaseItem: supply.deleteItem,
  getPurchaseAttachment: rawReceipts.get,
  getPurchaseDrafts: raw.listDrafts,
  getPurchaseNotas: raw.listNotas,
  getPurchases: raw.list,
  getSupplyPurchaseAttachment: supplyReceipts.get,
  getSupplyPurchaseDrafts: supply.listDrafts,
  getSupplyPurchaseNotas: supply.listNotas,
  getSupplyPurchases: supply.list,
  getBelanjaNotas,
  getMerks,
  getShoppingActivityLogs,
  getShoppingSummary,
  getSuppliers,
  updateBelanjaNota,
  updatePurchaseDraft: raw.updateDraft,
  updatePurchaseItem: raw.updateItem,
  updateSupplier,
  updateSupplyPurchaseDraft: supply.updateDraft,
  updateSupplyPurchaseItem: supply.updateItem,
};
