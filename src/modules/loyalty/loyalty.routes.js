const express = require("express");
const authenticate = require("../../shared/middleware/authenticate");
const { requireRole } = require("../../shared/middleware/authorize");
const { requireNumericId } = require("../../shared/middleware/validateParams");
const {
  addReward,
  deleteReward,
  getCustomer,
  getProgram,
  getVoucher,
  listMembers,
  listRedemptions,
  listStamps,
  redeemReward,
  resetMemberPin,
  updateProgram,
  updateReward,
} = require("./loyalty.controller");

const router = express.Router();
const staff = ["admin", "cashier"];
const adminOnly = requireRole(["admin"], "Hanya admin yang bisa mengatur Program Promo.");

router.get("/customers/:phone", authenticate, getCustomer);
// The QR on the back of a stamp card, scanned at the till.
router.get(
  "/vouchers/:code",
  authenticate,
  requireRole(staff, "Only admin or cashier can scan loyalty vouchers!"),
  getVoucher
);
// Member Stamp Card (admin and kasir): the stamps given, the rewards handed
// over and the members with all their stamps.
const staffOnly = requireRole(staff, "Only admin or cashier can view the stamp card members!");
router.get("/stamps", authenticate, staffOnly, listStamps);
router.get("/redemptions", authenticate, staffOnly, listRedemptions);
router.get("/members", authenticate, staffOnly, listMembers);
// A member forgot their PIN: admins put it back to the last 4 digits of the number.
router.post(
  "/members/:id/reset-pin",
  authenticate,
  requireRole(["admin"], "Hanya admin yang bisa reset PIN member."),
  requireNumericId(),
  resetMemberPin
);
router.post(
  "/redemptions",
  authenticate,
  requireRole(staff, "Only admin or cashier can redeem loyalty rewards!"),
  redeemReward
);

// Program Promo: the stamp card on/off, its rules and its rewards. Admins
// only; all but each reward's menu is changed by the HQ outlet only, which
// the loyalty app checks (403 not_hq).
router.get("/program", authenticate, getProgram);
router.put("/program", authenticate, adminOnly, updateProgram);
router.post("/rewards", authenticate, adminOnly, addReward);
router.put("/rewards/:id", authenticate, adminOnly, requireNumericId(), updateReward);
router.delete("/rewards/:id", authenticate, adminOnly, requireNumericId(), deleteReward);

module.exports = router;
