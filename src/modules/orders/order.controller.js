const createHttpError = require("http-errors");
const { emitRealtimeEvent } = require("../../infrastructure/realtime/socket");
const asyncHandler = require("../../shared/http/asyncHandler");
const loyaltyRewards = require("../loyalty/loyalty.rewards");
const loyaltyService = require("../loyalty/loyalty.service");
const orderService = require("./order.service");

const ORDER_STATUSES = ["In Progress", "Completed"];

const emitOrderChanged = (action, orderId) =>
  emitRealtimeEvent("orders:changed", { action, orderId });

const addOrder = asyncHandler(async (req, res, next) => {
  if (
    req.body?.orderType === "Online" &&
    !req.body?.orderPlatformId &&
    !req.body?.orderPlatform
  ) {
    return next(createHttpError(400, "Online order platform is required!"));
  }

  // Loyalty rewards in the cart (a free coffee / rice bowl) are checked
  // first and made free; they are redeemed once the order is saved.
  const { orderData, claims } = await loyaltyRewards.prepareRewardOrder(req.body);
  const order = await orderService.create(orderData);
  emitOrderChanged("created", order.id);
  emitRealtimeEvent("stock:changed", {
    action: "stock-deducted-by-order",
    orderId: order.id,
  });
  // The signed-in cashier (id and name) goes with the reward and the stamp.
  const loyalty = claims.length
    ? await loyaltyRewards.redeemClaims(order, claims, loyaltyService.cashierOf(req.user))
    : null;
  // Not awaited: the order is saved whether or not loyalty answers.
  loyaltyService.stampOrderInBackground(order, req.user);
  res.status(201).json({
    success: true,
    message: "Order created!",
    data: order,
    ...(loyalty ? { loyalty } : {}),
  });
});

// The list response has no `success` flag; the frontend reads `data` only.
const getOrders = asyncHandler(async (req, res) => {
  const orders = await orderService.findAll();
  res.status(200).json({ data: orders });
});

const getCustomerName = asyncHandler(async (req, res) => {
  const phone = req.query.phone;
  if (typeof phone !== "string" || !/^\d{10,15}$/.test(phone)) {
    throw createHttpError(400, "Nomor telepon tidak valid.");
  }
  const name = await orderService.findCustomerName(phone.replace(/^628/, "08"));
  res.set("Cache-Control", "no-store").json({ data: { name } });
});

const getCustomerSuggestions = asyncHandler(async (req, res) => {
  const { prefix } = req.query;
  if (typeof prefix !== "string" || !/^\d{6,15}$/.test(prefix)) {
    throw createHttpError(400, "Masukkan minimal 6 digit awal nomor telepon.");
  }
  const matches = await orderService.findCustomerSuggestions(prefix.replace(/^628/, "08"));
  res.set("Cache-Control", "no-store").json({ data: matches });
});

const getOrderById = asyncHandler(async (req, res, next) => {
  const order = await orderService.findById(req.params.id);

  if (!order) {
    return next(createHttpError(404, "Order not found!"));
  }

  res.status(200).json({ success: true, data: order });
});

// HPP rincian of one sold item (Rekap): its bahan and what they cost.
const getOrderItemCosts = asyncHandler(async (req, res, next) => {
  const costs = await orderService.findItemCosts(req.params.itemId);

  if (!costs) {
    return next(createHttpError(404, "Item pesanan tidak ditemukan."));
  }

  res.status(200).json({ success: true, data: costs });
});

const updateOrder = asyncHandler(async (req, res, next) => {
  const { orderStatus } = req.body;

  if (!ORDER_STATUSES.includes(orderStatus)) {
    return next(createHttpError(400, "Invalid order status!"));
  }

  const order = await orderService.updateStatus(req.params.id, orderStatus);

  if (!order) {
    return next(createHttpError(404, "Order not found!"));
  }

  emitOrderChanged("updated", order.id);
  res.status(200).json({ success: true, message: "Order updated", data: order });
});

// Stiker cup: the barista's printer printed this order's stickers.
const markStickersPrinted = asyncHandler(async (req, res, next) => {
  const order = await orderService.markStickersPrinted(req.params.id);

  if (!order) {
    return next(createHttpError(404, "Order not found!"));
  }

  emitOrderChanged("stickers-printed", order.id);
  res.status(200).json({ success: true, message: "Stiker tercetak", data: order });
});

const updateCateringPaymentStatus = asyncHandler(async (req, res, next) => {
  const { isPaid } = req.body;

  if (typeof isPaid !== "boolean") {
    return next(createHttpError(400, "Invalid payment status!"));
  }

  const order = await orderService.updateCateringPaidStatus(req.params.id, isPaid);

  if (!order) {
    return next(createHttpError(404, "Catering order not found!"));
  }

  emitOrderChanged("catering-payment-updated", order.id);
  res.status(200).json({
    success: true,
    message: isPaid ? "Catering order marked as paid" : "Catering order marked as unpaid",
    data: order,
  });
});

const addCateringPayment = asyncHandler(async (req, res, next) => {
  const paymentAmount = Number(req.body.amount);

  if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) {
    return next(createHttpError(400, "Payment amount must be greater than 0!"));
  }

  const order = await orderService.addCateringPayment(req.params.id, paymentAmount);

  if (!order) {
    return next(createHttpError(404, "Catering order not found!"));
  }

  emitOrderChanged("catering-payment-added", order.id);
  res.status(200).json({
    success: true,
    message: "Catering payment added",
    data: order,
  });
});

const deleteOrder = asyncHandler(async (req, res, next) => {
  const id = Number(req.params.id);
  const deleted = await orderService.remove(req.params.id);

  if (!deleted) {
    return next(createHttpError(404, "Order not found!"));
  }

  emitOrderChanged("deleted", id);
  emitRealtimeEvent("stock:changed", {
    action: "stock-restored-by-order-delete",
    orderId: id,
  });

  res.status(200).json({
    success: true,
    message: "Order deleted",
  });
});

module.exports = {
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
};
