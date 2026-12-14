// Biaya QRIS (MDR) of a nota, saved with it in orders.qris_fee so a later
// change of the rate leaves old notas as they were. The shop pays it: the
// customer pays the menu price, the bank keeps 0.7%.
// - Online orders are settled by the platform: no QRIS fee.
// - From 1 October 2026 a QRIS payment up to Rp100.000 is free (MDR 0%); a
//   larger one pays 0.7% of the whole amount. Before that every one paid 0.7%.
// The same rule as the frontend's orders/utils/orderMetrics.
const QRIS_FEE_RATE = 0.007;
const QRIS_FREE_LIMIT = 100000;
const QRIS_FREE_LIMIT_SINCE = "2026-10-01";

const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;

const isQrPayment = (paymentMethod) =>
  String(paymentMethod || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .includes("qr");

// amount: what the customer paid; dateKey: the nota's day (YYYY-MM-DD).
const qrisFeeOf = ({ orderType, paymentMethod, amount, dateKey }) => {
  const paid = Math.max(Number(amount) || 0, 0);
  if (orderType === "Online" || !isQrPayment(paymentMethod) || paid === 0) return 0;
  if (paid <= QRIS_FREE_LIMIT && String(dateKey || "") >= QRIS_FREE_LIMIT_SINCE) return 0;
  return roundMoney(paid * QRIS_FEE_RATE);
};

module.exports = {
  QRIS_FEE_RATE,
  QRIS_FREE_LIMIT,
  QRIS_FREE_LIMIT_SINCE,
  isQrPayment,
  qrisFeeOf,
  roundMoney,
};
