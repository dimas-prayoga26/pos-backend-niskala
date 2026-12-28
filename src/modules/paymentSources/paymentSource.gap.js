// Dashboard → Gap Rekening (admins): per rekening (payment source) and month,
// what came in, what went out, and the gap between them.
// - Pemasukan: every order's money by channel, as paymentSource.orderIncome
//   counts it (cash to Uang Tunai; QRIS and platforms, after their fee, to Rek.
//   Penjualan), plus saldo masuk recorded by hand.
// - Pengeluaran: the posted notas paid from it by kategori, as the cards of
//   Pengeluaran, plus saldo keluar recorded by hand.
// - An admin may type what was really received per channel, which then counts
//   instead of the POS figure, and the real saldo at the end of the month.
// - Saldo seharusnya is the gap added up month after month; selisih is the real
//   saldo minus it.
// It reads orders and notas from the first month on, not the saldo ledger,
// which starts at FUND_START. Nothing here changes a saldo.
const createError = require("http-errors");
const { pool } = require("../../infrastructure/database/pool");
const { number, todayKey } = require("../../shared/utils/validate");
const { REFERENCE_TYPES } = require("./paymentSource.ledger");
const { fundRoleOf, isCash, isQr, moneyOf } = require("./paymentSource.orderIncome");

const BALANCE_ITEM = "saldo";
const MANUAL_ITEM = "manual";
const RAW_CATEGORY = "Bahan Baku";
const CATEGORIES = [RAW_CATEGORY, "Peralatan", "Perlengkapan", "Operasional", "Promosi"];
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_AMOUNT = 999999999999.99;

const cents = (value) => Math.round((Number(value) || 0) * 100);
const keyOf = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const nextMonth = (month) => {
  const [year, number_] = month.split("-").map(Number);
  return number_ === 12 ? `${year + 1}-01` : `${year}-${String(number_ + 1).padStart(2, "0")}`;
};
const monthsBetween = (first, last) => {
  const months = [];
  for (let month = first; month <= last; month = nextMonth(month)) months.push(month);
  return months;
};

// The source a nota was paid from. Notas saved before the sources existed, and
// the ones taken over from the rekap sheet, only have its name as text.
const findNotaSource = (sources, { payment_source_id: id, payment_method: method }) => {
  if (id) return sources.find((source) => source.id === id) || null;
  const name = keyOf(method);
  if (!name) return null;
  const role = isCash(method) ? "cash" : fundRoleOf(method);
  return (
    sources.find((source) => keyOf(source.name) === name) ||
    (role && sources.find((source) => source.role === role)) ||
    (name.length > 2 && sources.find((source) => keyOf(source.name).includes(name))) ||
    null
  );
};

// How an order was paid, as one line of Pemasukan.
const channelOf = (order, role) => {
  if (role === "cash") return "Tunai";
  if (order.order_type === "Online") return order.platform_name || order.payment_method || "Online";
  return isQr(order.payment_method) ? "QRIS" : order.payment_method || "Non Tunai";
};

const createPaymentGapService = (db) => {
  const loadSources = async () => {
    const [rows] = await db.query("SELECT id, name, is_active FROM meta_data_payment_source ORDER BY sort_order, id");
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      isActive: Boolean(row.is_active),
      role: fundRoleOf(row.name),
    }));
  };

  const loadRows = () =>
    Promise.all([
      db.query(
        `SELECT DATE_FORMAT(o.order_date, '%Y-%m') AS month, o.order_type, o.payment_method, o.net_total, o.qris_fee,
                op.platform_name, cod.order_id AS catering_order_id, cod.payment_plan AS catering_payment_plan,
                cod.dp_received AS catering_dp_received, cod.is_paid AS catering_is_paid
         FROM orders o
         LEFT JOIN order_platforms op ON op.order_id = o.id
         LEFT JOIN order_catering_details cod ON cod.order_id = o.id`
      ),
      db.query(
        `SELECT DATE_FORMAT(purchase_date, '%Y-%m') AS month, payment_source_id, payment_method, SUM(total) AS total
         FROM history_stock_raw_purchases WHERE status = 'posted'
         GROUP BY month, payment_source_id, payment_method`
      ),
      db.query(
        `SELECT DATE_FORMAT(p.purchase_date, '%Y-%m') AS month, p.payment_source_id, p.payment_method,
                COALESCE(s.category, i.category) AS category, SUM(i.cost_total) AS total
         FROM history_stock_supply_purchase_items i
         JOIN history_stock_supply_purchases p ON p.id = i.purchase_id
         LEFT JOIN stock_supply_items s ON s.id = i.supply_item_id
         WHERE p.status = 'posted'
         GROUP BY month, p.payment_source_id, p.payment_method, COALESCE(s.category, i.category)`
      ),
      db.query(
        `SELECT DATE_FORMAT(mutation_date, '%Y-%m') AS month, payment_source_id,
                SUM(amount_in) AS amount_in, SUM(amount_out) AS amount_out
         FROM history_payment_source_mutations WHERE reference_type = ?
         GROUP BY month, payment_source_id`,
        [REFERENCE_TYPES.manual]
      ),
      db.query(
        `SELECT a.payment_source_id, a.month, a.item, a.amount, u.name AS user_name,
                DATE_FORMAT(a.updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at
         FROM payment_source_actuals a LEFT JOIN users u ON u.id = a.user_id
         ORDER BY a.updated_at, a.id`
      ),
    ]).then((results) => results.map(([rows]) => rows));

  // { months: ["2026-07", ...], sources: [{ id, name, isActive, role, months: [...] }] }
  // A nota or order of no known rekening is counted under a source without id.
  const report = async () => {
    const [sources, [orders, rawNotas, supplyLines, manual, actuals]] = await Promise.all([loadSources(), loadRows()]);
    const unlinked = { id: null, name: "Tanpa Rekening", isActive: true, role: null };
    const books = new Map(
      [...sources, unlinked].map((source) => [
        source,
        // channels: every channel this rekening ever had, key -> name.
        { channels: new Map(), income: new Map(), spending: new Map(), actuals: new Map() },
      ])
    );
    const months = new Set([todayKey().slice(0, 7)]);
    const add = (book, side, month, line, amount) => {
      if (!amount) return;
      months.add(month);
      if (!book[side].has(month)) book[side].set(month, new Map());
      const lines = book[side].get(month);
      lines.set(line, (lines.get(line) || 0) + amount);
    };
    const byRole = (role) => sources.find((source) => source.role === role) || unlinked;
    const byId = (id) => sources.find((source) => source.id === id);

    for (const order of orders) {
      const money = moneyOf(order);
      if (!money?.cents) continue;
      const book = books.get(byRole(money.role));
      const channel = channelOf(order, money.role);
      const key = keyOf(channel) || "lainnya";
      if (!book.channels.has(key)) book.channels.set(key, channel);
      add(book, "income", order.month, key, money.cents);
    }
    for (const nota of rawNotas) {
      add(books.get(findNotaSource(sources, nota) || unlinked), "spending", nota.month, RAW_CATEGORY, cents(nota.total));
    }
    for (const line of supplyLines) {
      add(books.get(findNotaSource(sources, line) || unlinked), "spending", line.month, line.category, cents(line.total));
    }
    for (const row of manual) {
      const book = books.get(byId(row.payment_source_id));
      add(book, "income", row.month, MANUAL_ITEM, cents(row.amount_in));
      add(book, "spending", row.month, MANUAL_ITEM, cents(row.amount_out));
      if (cents(row.amount_in)) book.channels.set(MANUAL_ITEM, "Saldo Masuk");
    }
    for (const row of actuals) {
      const book = books.get(byId(row.payment_source_id));
      if (!book.actuals.has(row.month)) book.actuals.set(row.month, new Map());
      book.actuals.get(row.month).set(row.item, row);
      months.add(row.month);
      if (row.item !== BALANCE_ITEM && !book.channels.has(row.item)) book.channels.set(row.item, row.item);
    }

    const sorted = [...months].sort();
    const monthList = monthsBetween(sorted[0], sorted.at(-1));
    const rowsOf = (source, book) => {
      // A rekening without sales takes only what is recorded by hand.
      if (!book.channels.size) book.channels.set(MANUAL_ITEM, "Saldo Masuk");
      let expected = 0;
      return monthList.map((month) => {
        const typed = book.actuals.get(month) || new Map();
        const income = [...book.channels].map(([key, label]) => ({
          key,
          label,
          counted: book.income.get(month)?.get(key) || 0,
          actual: typed.has(key) ? cents(typed.get(key).amount) : null,
        }));
        const spent = book.spending.get(month) || new Map();
        const spending = [
          ...CATEGORIES,
          ...[...spent.keys()].filter((line) => line !== MANUAL_ITEM && !CATEGORIES.includes(line)),
          MANUAL_ITEM,
        ]
          .filter((line) => spent.get(line))
          .map((line) => ({ label: line === MANUAL_ITEM ? "Saldo Keluar" : line, amount: spent.get(line) }));
        const incomeCounted = income.reduce((sum, line) => sum + line.counted, 0);
        const incomeTotal = income.reduce((sum, line) => sum + (line.actual ?? line.counted), 0);
        const spendingTotal = spending.reduce((sum, line) => sum + line.amount, 0);
        const balance = typed.has(BALANCE_ITEM) ? cents(typed.get(BALANCE_ITEM).amount) : null;
        const last = [...typed.values()].at(-1);
        expected += incomeTotal - spendingTotal;

        return {
          month,
          income: income.map((line) => ({
            ...line,
            counted: line.counted / 100,
            actual: line.actual === null ? null : line.actual / 100,
          })),
          spending: spending.map((line) => ({ ...line, amount: line.amount / 100 })),
          incomeCounted: incomeCounted / 100,
          incomeTotal: incomeTotal / 100,
          spendingTotal: spendingTotal / 100,
          gap: (incomeTotal - spendingTotal) / 100,
          expectedBalance: expected / 100,
          actualBalance: balance === null ? null : balance / 100,
          difference: balance === null ? null : (balance - expected) / 100,
          updatedBy: last?.user_name || "",
          updatedAt: last?.updated_at || null,
        };
      });
    };

    return {
      months: monthList,
      sources: [...books]
        .filter(([source, book]) => source !== unlinked || book.income.size || book.spending.size)
        .map(([source, book]) => ({ ...source, months: rowsOf(source, book) })),
    };
  };

  // entries: [{ id, month, item, amount }], all or none; amount null empties it.
  const writeActuals = async (entries, userId = null) => {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      for (const { id, month, item, amount } of entries) {
        if (amount === null) {
          await connection.query(
            "DELETE FROM payment_source_actuals WHERE payment_source_id = ? AND month = ? AND item = ?",
            [id, month, item]
          );
        } else {
          await connection.query(
            `INSERT INTO payment_source_actuals (payment_source_id, month, item, amount, user_id)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE amount = VALUES(amount), user_id = VALUES(user_id), updated_at = CURRENT_TIMESTAMP`,
            [id, month, item, amount, userId]
          );
        }
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  };

  // body: { balance, income: { <channel key>: amount } }. null empties a
  // figure (the POS one counts again); what is not sent stays as it is.
  const saveActuals = async (id, month, body = {}, userId = null) => {
    id = number(id, 1, 4294967295, 0, "ID sumber pembayaran");
    if (!MONTH.test(month) || month > todayKey().slice(0, 7)) throw createError(400, "Bulan tidak valid.");
    const { income = {}, balance } = body || {};
    if (!income || typeof income !== "object" || Array.isArray(income)) throw createError(400, "Uang masuk tidak valid.");

    const source = (await report()).sources.find((row) => row.id === id);
    if (!source) throw createError(404, "Sumber pembayaran tidak ditemukan.");
    const channels = new Set(source.months[0].income.map((line) => line.key));
    const items = Object.entries(income).map(([key, amount]) => {
      if (!channels.has(key)) throw createError(400, "Jenis uang masuk tidak dikenal. Muat ulang halaman.");
      return [key, amount === null ? null : number(amount, 0, MAX_AMOUNT, 2, "Uang masuk asli")];
    });
    if (balance !== undefined) {
      items.push([BALANCE_ITEM, balance === null ? null : number(balance, 0, MAX_AMOUNT, 2, "Saldo asli")]);
    }
    if (!items.length) throw createError(400, "Tidak ada yang diubah.");

    await writeActuals(items.map(([item, amount]) => ({ id, month, item, amount })), userId);
    return report();
  };

  return { report, saveActuals };
};

module.exports = {
  ...createPaymentGapService(pool),
  CATEGORIES,
  MONTH,
  RAW_CATEGORY,
  channelOf,
  createPaymentGapService,
  findNotaSource,
  keyOf,
  nextMonth,
};
