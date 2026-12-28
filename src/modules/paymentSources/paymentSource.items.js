// The barang of the posted notas of a month, each with the rekening it was paid
// from: what Gap Rekening lays next to the rows of the Google Sheet.
const { RAW_CATEGORY, findNotaSource, nextMonth } = require("./paymentSource.gap");

// Whose wages they are is nobody else's business: "Gaji Budi" goes out as "Gaji".
const hideNames = (text) => String(text || "").replace(/\b(gaji|payroll|upah|kasbon|thr)\b.*/is, "$1");

const loadItems = async (db, month, sources) => {
  const range = [`${month}-01`, `${nextMonth(month)}-01`];
  const [[raw], [supply]] = await Promise.all([
    db.query(
      `SELECT p.id AS nota, DATE_FORMAT(p.purchase_date, '%Y-%m-%d') AS date, p.suplier_name, p.payment_source_id,
              p.payment_method, i.item_name, i.cost_total
       FROM history_stock_raw_purchase_items i JOIN history_stock_raw_purchases p ON p.id = i.purchase_id
       WHERE p.status = 'posted' AND p.purchase_date >= ? AND p.purchase_date < ?
       ORDER BY p.purchase_date, p.id, i.id`,
      range
    ),
    db.query(
      `SELECT p.id AS nota, DATE_FORMAT(p.purchase_date, '%Y-%m-%d') AS date, p.suplier_name, p.payment_source_id,
              p.payment_method, i.item_name, i.cost_total, COALESCE(s.category, i.category) AS category
       FROM history_stock_supply_purchase_items i
       JOIN history_stock_supply_purchases p ON p.id = i.purchase_id
       LEFT JOIN stock_supply_items s ON s.id = i.supply_item_id
       WHERE p.status = 'posted' AND p.purchase_date >= ? AND p.purchase_date < ?
       ORDER BY p.purchase_date, p.id, i.id`,
      range
    ),
  ]);
  return [...raw.map((row) => ({ ...row, category: RAW_CATEGORY })), ...supply].map((row, index) => ({
    ref: `P${index + 1}`,
    nota: row.nota,
    date: row.date,
    store: hideNames(row.suplier_name),
    name: hideNames(row.item_name),
    sourceId: findNotaSource(sources, row)?.id ?? null,
    category: row.category,
    amount: Number(row.cost_total),
  }));
};

module.exports = { hideNames, loadItems };
