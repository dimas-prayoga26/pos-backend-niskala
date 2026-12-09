const express = require("express");
const authenticate = require("../../shared/middleware/authenticate");
const { requireRole } = require("../../shared/middleware/authorize");
const { requireNumericId } = require("../../shared/middleware/validateParams");
const {
  addCateringPayment,
  addOrder,
  deleteOrder,
  getCustomerName,
  getCustomerSuggestions,
  getOrderById,
  getOrderItemCosts,
  getOrders,
  markStickersPrinted,
  updateCateringPaymentStatus,
  updateOrder,
} = require("./order.controller");
const {
  createThermalPrintUrl,
  getThermalPrintDocument,
} = require("./orderPrint.controller");

const router = express.Router();
const validId = requireNumericId();
const staff = ["admin", "cashier"];

router.post("/", authenticate, addOrder);
router.get("/", authenticate, getOrders);
const customerLookupAccess = requireRole(staff, "Hanya admin atau kasir yang bisa mencari pelanggan.");
router.get("/customer-name", authenticate, customerLookupAccess, getCustomerName);
router.get("/customer-suggestions", authenticate, customerLookupAccess, getCustomerSuggestions);

// Thermal print documents are fetched by the RawBT app without a session.
router.post("/:id/thermal-print-url", authenticate, validId, createThermalPrintUrl);
router.get("/:id/thermal-print/:token", validId, getThermalPrintDocument);

// Stiker cup: the device at the barista's printer marks what it printed.
router.patch("/:id/stickers-printed", authenticate, validId, markStickersPrinted);

router.put(
  "/:id/catering-payment",
  authenticate,
  validId,
  requireRole(staff, "Only admin or cashier can update catering payment status!"),
  updateCateringPaymentStatus
);
router.patch(
  "/:id/catering-payment/add",
  authenticate,
  validId,
  requireRole(staff, "Only admin or cashier can add catering payment!"),
  addCateringPayment
);
router.get(
  "/items/:itemId/costs",
  authenticate,
  requireNumericId({ param: "itemId" }),
  getOrderItemCosts
);
router.get("/:id", authenticate, validId, getOrderById);
router.put(
  "/:id",
  authenticate,
  validId,
  requireRole("cashier", "Only cashier can update order status!"),
  updateOrder
);
router.delete(
  "/:id",
  authenticate,
  validId,
  requireRole(staff, "Only admin or cashier can delete orders!"),
  deleteOrder
);

module.exports = router;
