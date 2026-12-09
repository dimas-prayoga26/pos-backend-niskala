const createHttpError = require("http-errors");
const asyncHandler = require("../../shared/http/asyncHandler");
const { LoyaltyRefusedError, LoyaltyUnavailableError } = require("./loyalty.client");
const loyaltyRewards = require("./loyalty.rewards");
const loyaltyService = require("./loyalty.service");

// Loyalty errors keep their status; the refusal reason goes in details so
// the cashier screen can tell "not ready" from "loyalty is down".
const toHttpError = (error) => {
  if (error instanceof LoyaltyRefusedError) {
    return createHttpError(error.statusCode, error.message, {
      details: { reason: error.reason, errors: error.details },
    });
  }
  if (error instanceof LoyaltyUnavailableError) {
    return createHttpError(503, "Loyalty sedang tidak tersedia.", {
      details: { reason: "unavailable" },
    });
  }
  return error;
};

const getCustomer = asyncHandler(async (req, res, next) => {
  try {
    const data = await loyaltyService.lookupCustomer(req.params.phone);
    res.set("Cache-Control", "no-store");
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(toHttpError(error));
  }
});

// The cashier scanned a stamp card voucher QR (POS cart, Nomor Telepon).
const getVoucher = asyncHandler(async (req, res, next) => {
  try {
    const data = await loyaltyService.lookupVoucher(req.params.code);
    res.set("Cache-Control", "no-store");
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(toHttpError(error));
  }
});

// A whole number ≥ min from the request body, else 400 with the message.
const wholeNumberOf = (value, min, message) => {
  const number = typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
  if (!Number.isInteger(number) || number < min) throw createHttpError(400, message);
  return number;
};

// The reward by its id (rewardId, ready_rewards[].id) or, from an older
// screen, by its stamp (rewardStamps).
const redeemReward = asyncHandler(async (req, res, next) => {
  const phone = String(req.body?.phone || "").trim();
  const hasRewardId = req.body?.rewardId !== undefined && req.body?.rewardId !== null && req.body?.rewardId !== "";
  const rewardId = hasRewardId ? Number(req.body.rewardId) : null;
  const rewardStamps = Number(req.body?.rewardStamps);
  const isRewardValid = hasRewardId
    ? Number.isInteger(rewardId) && rewardId > 0
    : Number.isInteger(rewardStamps) && rewardStamps > 0;

  if (!phone || !isRewardValid) {
    return next(createHttpError(400, "Nomor HP dan hadiah wajib diisi."));
  }

  try {
    const cashier = loyaltyService.cashierOf(req.user);
    const data = await loyaltyService.redeemReward({
      phone,
      rewardId,
      rewardStamps: hasRewardId ? undefined : rewardStamps,
      cashierId: cashier.id,
      cashierName: cashier.name,
    });
    res.status(201).json({ success: true, message: "Hadiah ditukar.", data });
  } catch (error) {
    next(toHttpError(error));
  }
});

// Program Promo. Read by every signed-in user (the menu form
// lists the rewards); changed by admins only (routes), and its rules and
// rewards by the HQ outlet only (the loyalty app's 403 not_hq). Loyalty's
// own checks come back as they are: a 422 with its errors field by field.
const withLoyalty = (run) =>
  asyncHandler(async (req, res, next) => {
    try {
      const data = await run(req);
      res.set("Cache-Control", "no-store");
      res.status(200).json({ success: true, data });
    } catch (error) {
      next(toHttpError(error));
    }
  });

const getProgram = withLoyalty(() => loyaltyService.getProgram());

// A change is logged in the loyalty dashboard (Log aktivitas) under the
// signed-in POS user's name.
const asActor = (req) => ({ actor: req.user?.name });

// The card's rules, by the program's own names (program.rules, and loyalty's
// 422 errors): whole numbers, their limits checked by loyalty (program.limits).
const PROGRAM_RULES = ["stamps_per_card", "min_order_total", "max_stamps_per_day", "card_valid_months"];

// Any of { active, stamps_per_card, min_order_total, max_stamps_per_day,
// card_valid_months }.
const updateProgram = withLoyalty((req) => {
  const body = req.body || {};
  const patch = {};
  if (body.active !== undefined) {
    if (typeof body.active !== "boolean") throw createHttpError(400, "Status program tidak valid.");
    patch.active = body.active;
  }
  for (const rule of PROGRAM_RULES) {
    if (body[rule] !== undefined) patch[rule] = wholeNumberOf(body[rule], 0, "Aturan Stamp Card harus angka bulat.");
  }
  if (!Object.keys(patch).length) {
    throw createHttpError(400, "Tidak ada yang diubah.");
  }
  return loyaltyService.setProgram(patch, asActor(req));
});

// The text fields of a reward given: label, short (empty: none) and kind
// (the picture on the card, one of program.reward_kinds; empty: unchanged).
const rewardTextOf = (body) => {
  const kind = String(body.kind ?? "").trim();
  return {
    ...(body.label !== undefined ? { label: String(body.label ?? "").trim() } : {}),
    ...(body.short !== undefined ? { short: String(body.short ?? "").trim() || null } : {}),
    ...(kind ? { kind } : {}),
  };
};

const addReward = withLoyalty((req) => {
  const body = req.body || {};
  const stamps = Number(body.stamps);
  const label = String(body.label ?? "").trim();
  if (!Number.isInteger(stamps) || stamps <= 0 || !label) {
    throw createHttpError(400, "Stamp dan nama hadiah wajib diisi.");
  }
  return loyaltyService.addReward(
    {
      stamps,
      label,
      short: String(body.short ?? "").trim(),
      kind: String(body.kind ?? "").trim(),
    },
    asActor(req)
  );
});

// Stamp Card → Riwayat: ?page=&perPage=&q= (phone, customer code or name).
const historyQuery = (req) => {
  const page = Number(req.query.page) || 1;
  const perPage = Number(req.query.perPage) || 20;
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(perPage) || perPage < 1 || perPage > 100) {
    throw createHttpError(400, "Halaman riwayat tidak valid.");
  }
  return { page, perPage, q: String(req.query.q || "").slice(0, 50) };
};

// Stamp Masuk and Hadiah of every outlet, or of one (?outlet=<its code>).
const outletHistoryQuery = (req) => ({
  ...historyQuery(req),
  outlet: String(req.query.outlet || "").trim().slice(0, 40),
});

const listStamps = withLoyalty((req) => loyaltyService.listStamps(outletHistoryQuery(req)));

const listRedemptions = withLoyalty((req) => loyaltyService.listRedemptions(outletHistoryQuery(req)));

// Stamp Card → Riwayat → Member: every member with all the stamps earned.
const listMembers = withLoyalty((req) => loyaltyService.listMembers(historyQuery(req)));

// Member Stamp Card → Reset PIN (admin).
const resetMemberPin = withLoyalty((req) => loyaltyService.resetMemberPin(req.params.id, asActor(req)));

// active / label / short / kind / stamps (its position on the card): HQ
// outlet only. promoMenuItemId: the Promo loyalty menu Tukar gives for the
// reward at this outlet (null: none yet), checked against the POS menus
// before loyalty keeps it; every outlet sets its own.
const updateReward = withLoyalty(async (req) => {
  const body = req.body || {};
  const patch = rewardTextOf(body);
  if (typeof body.active === "boolean") patch.active = body.active;
  if (body.stamps !== undefined) patch.stamps = wholeNumberOf(body.stamps, 1, "Posisi stamp tidak valid.");
  if (req.body?.promoMenuItemId !== undefined) {
    const menuItemId = req.body.promoMenuItemId === null ? null : Number(req.body.promoMenuItemId);
    if (menuItemId !== null) {
      if (!Number.isInteger(menuItemId) || menuItemId <= 0) {
        throw createHttpError(400, "Menu promo tidak valid.");
      }
      const menu = await loyaltyRewards.assertLoyaltyPromoMenu(menuItemId);
      // Its name, for the loyalty dashboard's Log aktivitas.
      if (menu?.name) patch.promo_menu_name = menu.name;
    }
    patch.promo_menu_item_id = menuItemId;
  }
  if (!Object.keys(patch).length) {
    throw createHttpError(400, "Tidak ada yang diubah.");
  }
  return loyaltyService.updateReward(req.params.id, patch, asActor(req));
});

// A reward never handed over (program.rewards[].deletable); else loyalty's
// 422 reward_in_use.
const deleteReward = withLoyalty((req) => loyaltyService.deleteReward(req.params.id, asActor(req)));

module.exports = {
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
};
