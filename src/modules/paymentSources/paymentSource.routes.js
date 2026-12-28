const express = require("express");
const authenticate = require("../../shared/middleware/authenticate");
const { requireRole } = require("../../shared/middleware/authorize");
const { requireNumericId } = require("../../shared/middleware/validateParams");
const {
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
} = require("./paymentSource.controller");

const router = express.Router();
// Balances are finance data: Metrik, Pengeluaran, Gap Rekening and Pengaturan,
// admins only.
const adminOnly = requireRole("admin", "Hanya admin yang bisa mengelola sumber pembayaran.");

router.use(authenticate, adminOnly);
router.get("/", getPaymentSources);
router.get("/spending", getPaymentSourceSpending);
router.get("/gap", getPaymentSourceGap);
router.get("/gap/reasons/:month", getPaymentSourceGapReasons);
router.get("/gap/spending/:year", getPaymentSourceGapSpending);
router.post("/gap/match", startPaymentSourceMatch);
router.put("/:id/gap/:month", requireNumericId(), updatePaymentSourceActuals);
router.post("/", addPaymentSource);
router.put("/:id", requireNumericId(), updatePaymentSource);
router.get("/:id/mutations", requireNumericId(), getPaymentSourceMutations);
router.post("/:id/mutations", requireNumericId(), addPaymentSourceMutation);

module.exports = router;
