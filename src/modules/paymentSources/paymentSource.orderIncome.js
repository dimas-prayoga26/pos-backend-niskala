// Saldo masuk from sales: each order dated from FUND_START puts its money into
// a payment source, as Metrik → Sumber Dana counts it (Dana Masuk). Cash to
// the kasir's source (Uang Tunai), QRIS and online platforms to Rek.
// Penjualan; the amount is the uang bersih: after the QRIS fee and the
// platform's cut, a catering DP only what was received. Konsumsi Crew brings
// nothing. The ledger keeps, per order, what it already posted, so a sync
// posts only the difference (a catering payment, a deleted order).
const { REFERENCE_TYPES, postMutation } = require("./paymentSource.ledger");

const FUND_START = "2026-12-01";
const QRIS_FEE_RATE = 0.007;
const QRIS_FREE_LIMIT = 100000;

const cents = (value) => Math.round((Number(value) || 0) * 100);
const comparable = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const isCash = (paymentMethod) => ["tunai", "cash"].includes(comparable(paymentMethod));
const isQr = (paymentMethod) => comparable(paymentMethod).includes("qr");

// "cash" for Uang Tunai (Kasir), "sales" for Rek. Penjualan, null for any
// other source (Rek. Perusahaan Niskala), by name like Metrik's fundRoleOf.
const fundRoleOf = (sourceName) => {
  const name = String(sourceName || "").toLowerCase();
  if (name.includes("tunai") || name.includes("kasir")) return "cash";
  if (name.includes("penjualan")) return "sales";
  return null;
};

// The money an order brought in, in cents, and where it goes: { role, cents },
// null when it brings none (Konsumsi Crew).
const moneyOf = (order) => {
  if (order.order_type === "Crew") return null;

  const role = order.order_type !== "Online" && isCash(order.payment_method) ? "cash" : "sales";
  const whole = cents(order.net_total) + cents(order.qris_fee);
  const isUnpaidDp = order.catering_order_id && order.catering_payment_plan === "DP" && !Number(order.catering_is_paid);
  const received = isUnpaidDp ? cents(order.catering_dp_received) : whole;
  let qrisFee = 0;
  if (order.order_type !== "Online" && isQr(order.payment_method)) {
    // The whole bill carries its saved fee; a DP part follows the rule.
    qrisFee = received === whole
      ? cents(order.qris_fee)
      : received > QRIS_FREE_LIMIT * 100 ? Math.round(received * QRIS_FEE_RATE) : 0;
  }
  return { role, cents: Math.max(received - qrisFee, 0) };
};

// What of it goes into the ledger, which starts at FUND_START.
const incomeOf = (order) => (order.order_day < FUND_START ? null : moneyOf(order));

const findOrder = async (connection, orderId) => {
  const [[order]] = await connection.query(
    `SELECT o.id, o.order_code, o.order_type, o.payment_method, o.net_total, o.qris_fee,
            DATE_FORMAT(o.order_date, '%Y-%m-%d') AS order_day,
            cod.order_id AS catering_order_id, cod.payment_plan AS catering_payment_plan,
            cod.dp_received AS catering_dp_received, cod.is_paid AS catering_is_paid
     FROM orders o
     LEFT JOIN order_catering_details cod ON cod.order_id = o.id
     WHERE o.id = ?`,
    [orderId]
  );
  return order || null;
};

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());

// Brings the saldo masuk of one order in line with its income, in the
// caller's transaction. removed: the order is being deleted, so all of it
// goes back out. Returns the mutations posted.
const syncOrderIncome = async (connection, orderId, { removed = false, userId = null } = {}) => {
  const order = await findOrder(connection, orderId);
  if (!order) return [];

  const income = removed ? null : incomeOf(order);
  const [sources] = await connection.query(
    "SELECT id, name FROM meta_data_payment_source ORDER BY sort_order, id"
  );
  const wanted = new Map();
  if (income?.cents) {
    const source = sources.find((row) => fundRoleOf(row.name) === income.role);
    if (source) wanted.set(source.id, income.cents);
  }

  const [postedRows] = await connection.query(
    `SELECT payment_source_id, SUM(amount_in) - SUM(amount_out) AS posted
     FROM history_payment_source_mutations
     WHERE order_id = ?
     GROUP BY payment_source_id`,
    [orderId]
  );
  const posted = new Map(postedRows.map((row) => [row.payment_source_id, cents(row.posted)]));

  const code = order.order_code || `#${order.id}`;
  const date = order.order_day >= FUND_START ? order.order_day : today();
  const mutations = [];
  for (const sourceId of new Set([...wanted.keys(), ...posted.keys()])) {
    const before = posted.get(sourceId) || 0;
    const difference = (wanted.get(sourceId) || 0) - before;
    if (!difference) continue;
    const note = removed
      ? `Penjualan ${code} dihapus`
      : before
        ? `Penjualan ${code} (perubahan)`
        : `Penjualan ${code}`;
    mutations.push(
      await postMutation(connection, {
        sourceId,
        amount: difference / 100,
        date,
        referenceType: REFERENCE_TYPES.order,
        referenceId: order.id,
        note,
        userId,
      })
    );
  }
  return mutations;
};

module.exports = { FUND_START, fundRoleOf, incomeOf, isCash, isQr, moneyOf, syncOrderIncome };
