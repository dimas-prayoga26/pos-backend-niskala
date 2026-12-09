// Loyalty stamps for POS orders. The loyalty app owns every loyalty rule and
// row, in its own database, for every outlet; the POS tells it which order
// was saved (with the order's facts: it no longer reads the POS database) and
// which reward the cashier handed over.
const logger = require("../../shared/logger");
const orderLoyalty = require("../orders/order.loyalty");
const client = require("./loyalty.client");

const STAMP_ORDER_TYPE = "Offline";
const WIB = "Asia/Jakarta";

// Program Promo on/off as last heard from the loyalty app. Off, a saved
// order is not sent for a stamp at all. Every answer that carries it
// refreshes it; after PROGRAM_STATE_TTL_MS it is asked again.
const PROGRAM_STATE_TTL_MS = 60 * 1000;
let programState = null;

const rememberProgramActive = (active) => {
  if (typeof active === "boolean") programState = { active, at: Date.now() };
};

const forgetProgramState = () => {
  programState = null;
};

// The signed-in POS user (req.user) as loyalty records the cashier.
const cashierOf = (user) => {
  const id = Number(user?.id ?? user?._id);
  const name = String(user?.name || "").trim();
  return { id: Number.isInteger(id) && id > 0 ? id : null, name: name || null };
};

const lookupCustomer = async (phone, deps) => {
  const { data } = await client.request(
    "GET",
    `/customers/${encodeURIComponent(String(phone || "").trim())}`,
    undefined,
    deps
  );
  rememberProgramActive(data?.program_active);
  return data;
};

// The QR on the back of a stamp card, scanned by the cashier:
// { status, ready, message, customer: { code, name, phone }, card_number,
// reward: { id, stamps, label, promo_menu_item_id } }. Not one of the loyalty
// app's vouchers: LoyaltyRefusedError 404 (reason invalid_voucher).
const VOUCHER_CODE = /^[A-Za-z0-9.-]{1,120}$/;

const lookupVoucher = async (code, deps) => {
  const trimmed = String(code || "").trim();
  if (!VOUCHER_CODE.test(trimmed)) {
    throw new client.LoyaltyRefusedError(404, {
      message: "QR ini bukan voucher Stamp Card Niskala.",
      reason: "invalid_voucher",
    });
  }
  const { data } = await client.request("GET", `/vouchers/${encodeURIComponent(trimmed)}`, undefined, deps);
  return data;
};

// rewardId: the reward (ready_rewards[].id), by its stamp for an older screen
// (rewardStamps). orderId / orderCode / menuItemId / menuName: the order the
// reward went out with and the menu given, when it is claimed in the POS.
const redeemReward = async (
  { phone, rewardId, rewardStamps, cashierId, cashierName, orderId, orderCode, menuItemId, menuName },
  deps
) => {
  const { data } = await client.request(
    "POST",
    "/redemptions",
    {
      phone,
      ...(rewardId ? { reward_id: rewardId } : { reward_stamps: rewardStamps }),
      cashier_id: cashierId ?? null,
      ...(cashierName ? { cashier_name: cashierName } : {}),
      ...(orderId ? { order_id: orderId } : {}),
      ...(orderCode ? { order_code: orderCode } : {}),
      ...(menuItemId ? { menu_item_id: menuItemId } : {}),
      ...(menuName ? { menu_name: menuName } : {}),
    },
    deps
  );
  return data;
};

// Program Promo: the stamp card (on/off, rules) and its rewards, kept by the
// loyalty app for every outlet; only the HQ outlet changes them (else 403
// not_hq), every outlet links a reward to its own menu. Every call answers
// with the whole program.
const programRequest = async (method, path, body, deps) => {
  const { data } = await client.request(method, path, body, deps);
  rememberProgramActive(data?.active);
  return data;
};

const getProgram = (deps) => programRequest("GET", "/program", undefined, deps);

// patch: any of { active, stamps_per_card, min_order_total,
// max_stamps_per_day, card_valid_months }.
const setProgram = (patch, deps) => programRequest("PUT", "/program", patch, deps);

// kind: the picture on the card (reward_kinds: bun, drink, other).
const addReward = ({ stamps, label, short, kind }, deps) =>
  programRequest(
    "POST",
    "/rewards",
    { stamps, label, ...(short ? { short } : {}), ...(kind ? { kind } : {}) },
    deps
  );

// patch: { active?, label?, short?, kind?, stamps?, promo_menu_item_id? }
const updateReward = (rewardId, patch, deps) =>
  programRequest("PUT", `/rewards/${encodeURIComponent(rewardId)}`, patch, deps);

// Only a reward never handed over (deletable); else 422 reward_in_use.
const deleteReward = (rewardId, deps) =>
  programRequest("DELETE", `/rewards/${encodeURIComponent(rewardId)}`, undefined, deps);

// Pengaturan → Stamp Card → Riwayat, newest first:
// { data, meta: { page, per_page, total, last_page } }; q: phone, code or
// name; outlet: one outlet's code (every outlet without it).
const listHistory = async (path, { page = 1, perPage = 20, q = "", outlet = "" } = {}, deps) => {
  const params = new URLSearchParams({ page: String(page), per_page: String(perPage) });
  if (String(q).trim()) params.set("q", String(q).trim());
  if (String(outlet).trim()) params.set("outlet", String(outlet).trim());
  return (await client.request("GET", `${path}?${params}`, undefined, deps)).data;
};

// The stamps given (with the outlet, order and cashier of each).
const listStamps = (options, deps) => listHistory("/stamps", options, deps);

// The rewards handed over.
const listRedemptions = (options, deps) => listHistory("/redemptions", options, deps);

// The members, most stamps first: every stamp each has earned, their card
// now, the rewards handed over and ready.
const listMembers = (options, deps) => listHistory("/members", options, deps);

// A member forgot their PIN: back to the last 4 digits of their number.
// Answers { id, own_pin: false }.
const resetMemberPin = async (memberId, deps) =>
  (await client.request("POST", `/members/${encodeURIComponent(memberId)}/reset-pin`, undefined, deps)).data;

// true / false; null when loyalty can't say, and the loyalty app's own
// rules then decide.
const isProgramActive = async (deps) => {
  if (programState && Date.now() - programState.at < PROGRAM_STATE_TTL_MS) return programState.active;
  try {
    const program = await getProgram(deps);
    return typeof program?.active === "boolean" ? program.active : null;
  } catch {
    return null;
  }
};

// "YYYY-MM-DD HH:mm:ss", WIB wall clock. The pool reads DATETIME as text
// (dateStrings) in the +07:00 session it was written in, so that text is
// kept; a Date (another driver setup) is written out in Asia/Jakarta.
const toWibDateTime = (value) => {
  if (value instanceof Date) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: WIB,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(value)
        .map((part) => [part.type, part.value])
    );
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
  }
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(String(value ?? ""));
  return match ? `${match[1]} ${match[2]}` : String(value ?? "");
};

// The stamp request: the order as the loyalty app needs it (an order.loyalty
// row). Its Kategori Promo (bundle) lines are summed apart: they earn no
// stamp. cashier: { id, name } of the POS user who saved it, when known.
const toStampRequest = (order, cashier) => ({
  order_id: Number(order.id),
  order_code: order.order_code || null,
  order_type: order.order_type,
  order_date: toWibDateTime(order.order_date),
  customer_phone: String(order.customer_phone || "").trim() || null,
  customer_name: String(order.customer_name || "").trim() || null,
  total_with_tax: Number(order.total_with_tax) || 0,
  lines_total: Number(order.lines_total) || 0,
  bundle_lines_total: Number(order.bundle_lines_total) || 0,
  bundle_lines: Number(order.bundle_lines) || 0,
  cashier_id: cashier?.id ?? null,
  cashier_name: cashier?.name || null,
});

const markSynced = async (orders, orderId) => {
  try {
    await orders.markLoyaltySynced(orderId);
  } catch (error) {
    logger.warn("Loyalty stamp not marked as synced", { orderId, error: error.message });
  }
};

// A refusal by one of loyalty's rules (below_minimum, daily_limit, ...) is
// final. One without a reason (a request loyalty could not read) is not.
const isRuleRefusal = (error) => error instanceof client.LoyaltyRefusedError && Boolean(error.reason);

// Asks loyalty for the order's stamp, with its facts read from the POS
// database (null: the order is gone). Answered, or refused by a rule, the
// order is marked synced; otherwise (loyalty down) it stays for loyalty.sync
// to send again. deps.orders: order.loyalty (a fake in unit tests).
const stampOrder = async (orderId, cashier, deps = {}) => {
  const orders = deps.orders || orderLoyalty;
  const order = await orders.findLoyaltyOrder(orderId);
  if (!order) return null;

  try {
    const { data } = await client.request("POST", "/stamps", toStampRequest(order, cashier), deps);
    await markSynced(orders, order.id);
    return data;
  } catch (error) {
    if (isRuleRefusal(error)) await markSynced(orders, order.id);
    throw error;
  }
};

// Only Offline orders keep the customer's phone, so only they earn stamps.
const shouldStamp = (order) =>
  Boolean(order?.id) &&
  (order.orderType || STAMP_ORDER_TYPE) === STAMP_ORDER_TYPE &&
  Boolean(String(order.customerDetails?.phone || "").trim());

// After an order is saved: asks for its stamp without holding up the
// response; user: the signed-in cashier (req.user). With no loyalty key
// (Pengaturan → API) it asks nothing. With the stamp card off it asks nothing
// either, and the order is done with (never stamped later). A lost call is
// sent again by loyalty.sync, so a failure is only logged.
const stampOrderInBackground = async (order, user, deps = {}) => {
  if (!shouldStamp(order)) return null;
  if (!deps.connection && !(await client.isConfigured())) return null;
  if ((await isProgramActive(deps)) === false) {
    await markSynced(deps.orders || orderLoyalty, order.id);
    return null;
  }

  try {
    return await stampOrder(order.id, cashierOf(user), deps);
  } catch (error) {
    logger.warn("Loyalty stamp not given", {
      orderId: order.id,
      reason: error.reason || "",
      error: error.message,
    });
    return null;
  }
};

module.exports = {
  addReward,
  cashierOf,
  deleteReward,
  forgetProgramState,
  getProgram,
  isProgramActive,
  isRuleRefusal,
  listMembers,
  listRedemptions,
  listStamps,
  lookupCustomer,
  lookupVoucher,
  redeemReward,
  resetMemberPin,
  setProgram,
  updateReward,
  shouldStamp,
  stampOrder,
  stampOrderInBackground,
  toStampRequest,
  toWibDateTime,
};
