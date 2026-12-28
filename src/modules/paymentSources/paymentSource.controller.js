const { emitRealtimeEvent } = require("../../infrastructure/realtime/socket");
const asyncHandler = require("../../shared/http/asyncHandler");
const PaymentGap = require("./paymentSource.gap");
const PaymentMatch = require("./paymentSource.match");
const PaymentReasons = require("./paymentSource.reasons");
const PaymentSource = require("./paymentSource.service");
const PaymentUsage = require("./paymentSource.usage");

// Balances change with purchases too, so clients refresh them on shopping:changed.
const notify = (action) => emitRealtimeEvent("shopping:changed", { action });

const getPaymentSources = asyncHandler(async (req, res) => {
  const data = await PaymentSource.list({ includeInactive: req.query.includeInactive === "true" });
  res.json({ success: true, data });
});

// Belanja per source from ?from=YYYY-MM-DD (Dana Keluar, admins).
const getPaymentSourceSpending = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await PaymentSource.spending({ from: req.query.from }) });
});

// Dashboard → Gap Rekening: pemasukan, pengeluaran and gap per source and month,
// next to what the Google Sheet says once Claude read it.
const getPaymentSourceGap = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await PaymentMatch.report() });
});

// The real uang masuk and saldo of one source in one month (YYYY-MM).
const updatePaymentSourceActuals = asyncHandler(async (req, res) => {
  await PaymentGap.saveActuals(req.params.id, req.params.month, req.body, req.user?.id);
  notify("payment-source-actuals");
  res.json({ success: true, data: await PaymentMatch.report() });
});

// Cocokkan dengan AI: goes on after the answer; the report says how far it is.
const startPaymentSourceMatch = asyncHandler(async (req, res) => {
  await PaymentMatch.start(req.user?.id);
  res.status(202).json({ success: true, data: await PaymentMatch.report() });
});

// Kenapa?: why a month (YYYY-MM) is not what the sheet says, with links to it.
const getPaymentSourceGapReasons = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await PaymentReasons.forMonth(req.params.month) });
});

// Rincian: what the uang keluar of a year (YYYY) went to, with links to the sheet.
const getPaymentSourceGapSpending = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await PaymentUsage.forYear(req.params.year) });
});

const addPaymentSource = asyncHandler(async (req, res) => {
  const data = await PaymentSource.save({ name: req.body?.name, isActive: req.body?.isActive !== false });
  notify("payment-source-created");
  res.status(201).json({ success: true, data });
});

// Sources are deactivated, never deleted: their mutations stay in the history.
const updatePaymentSource = asyncHandler(async (req, res) => {
  const data = await PaymentSource.save({
    id: req.params.id,
    name: req.body?.name,
    isActive: req.body?.isActive !== false,
  });
  notify("payment-source-updated");
  res.json({ success: true, data });
});

const getPaymentSourceMutations = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await PaymentSource.listMutations(req.params.id, req.query) });
});

const addPaymentSourceMutation = asyncHandler(async (req, res) => {
  const data = await PaymentSource.recordMutation(req.params.id, req.body, req.user?.id);
  notify("payment-source-mutation");
  res.status(201).json({ success: true, data });
});

module.exports = {
  addPaymentSource,
  addPaymentSourceMutation,
  getPaymentSourceGap,
  getPaymentSourceGapReasons,
  getPaymentSourceGapSpending,
  getPaymentSourceMutations,
  getPaymentSourceSpending,
  getPaymentSources,
  startPaymentSourceMatch,
  updatePaymentSource,
  updatePaymentSourceActuals,
};
