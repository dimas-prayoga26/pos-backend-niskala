// The money columns of orders, named for what they hold (2026-12-14):
//   total               -> subtotal   the menu prices
//   tax                 -> qris_fee   Biaya QRIS, saved with the nota (order.fees)
//   total_with_tax      -> net_total  uang bersih: subtotal - biaya platform - biaya QRIS
//   online_order_charge    dropped    never used (always 0)
// The platform's cut is order_platforms.platform_fee (bootstrap/platforms).
// Old notas get their QRIS fee once (seed_runs) and their net_total loses it;
// Tunai and Online notas keep their figures. Notas up to Rp100.000 of before
// October 2026 were given a fee too at first: it goes back once.
const { withTransaction } = require("../pool");
const logger = require("../../../shared/logger");
const { QRIS_FEE_RATE, QRIS_FREE_LIMIT } = require("../../../modules/orders/order.fees");

const BACKFILL_SEED = "orders_qris_fee_v1";
const FREE_LIMIT_SEED = "orders_qris_fee_free_limit";

const RENAMES = [
  ["total", "subtotal", "DECIMAL(12,2) NOT NULL DEFAULT 0"],
  ["tax", "qris_fee", "DECIMAL(12,2) NOT NULL DEFAULT 0"],
  ["total_with_tax", "net_total", "DECIMAL(12,2) NOT NULL DEFAULT 0"],
];

const columnsOf = async (db, table) => {
  const [rows] = await db.query(
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ?`,
    [table]
  );
  return new Set(rows.map((row) => row.name));
};

// Runs work(connection) once per database.
const runOnce = async (db, seed, work) => {
  const [done] = await db.query("SELECT name FROM seed_runs WHERE name = ?", [seed]);
  if (done.length) return;

  try {
    const summary = await withTransaction(async (connection) => {
      // Claimed first, so a second process booting at the same time stops here.
      await connection.query("INSERT INTO seed_runs (name) VALUES (?)", [seed]);
      return work(connection);
    });
    logger.info("Orders: QRIS fees of old notas set", { seed, ...summary });
  } catch (error) {
    if (error.code !== "ER_DUP_ENTRY") {
      logger.error("Orders QRIS fees not set; retried on the next boot", { seed, error: error.message });
    }
  }
};

const backfillQrisFees = async (connection) => {
  // qris_fee held the old item tax, never used (no category is taxed).
  const [cleared] = await connection.query("UPDATE orders SET qris_fee = 0 WHERE qris_fee <> 0");
  // net_total still holds what was paid; the fee comes off it. Assigned left
  // to right, so both read the paid amount.
  const [charged] = await connection.query(
    `UPDATE orders
     SET qris_fee = ROUND(net_total * ?, 2),
         net_total = net_total - ROUND(net_total * ?, 2)
     WHERE order_type <> 'Online'
       AND LOWER(payment_method) LIKE '%qr%'
       AND net_total > ?`,
    [QRIS_FEE_RATE, QRIS_FEE_RATE, QRIS_FREE_LIMIT]
  );
  return { oldTaxCleared: cleared.affectedRows, qrisNotas: charged.affectedRows };
};

// What was paid (net_total + qris_fee) stays the same.
const returnFeesWithinFreeLimit = async (connection) => {
  const [returned] = await connection.query(
    `UPDATE orders
     SET net_total = net_total + qris_fee, qris_fee = 0, updated_at = updated_at
     WHERE order_type <> 'Online'
       AND LOWER(payment_method) LIKE '%qr%'
       AND qris_fee > 0
       AND net_total + qris_fee <= ?`,
    [QRIS_FREE_LIMIT]
  );
  return { qrisNotas: returned.affectedRows };
};

const ensureOrderTotalsSchema = async (db) => {
  const columns = await columnsOf(db, "orders");
  for (const [from, to, definition] of RENAMES) {
    if (columns.has(from) && !columns.has(to)) {
      await db.query(`ALTER TABLE orders CHANGE COLUMN ${from} ${to} ${definition}`);
    }
  }

  if (columns.has("online_order_charge")) {
    const [[{ used }]] = await db.query("SELECT COUNT(*) AS used FROM orders WHERE online_order_charge <> 0");
    if (Number(used) === 0) await db.query("ALTER TABLE orders DROP COLUMN online_order_charge");
    else logger.warn("orders.online_order_charge kept: some orders use it", { orders: Number(used) });
  }

  await db.query(`CREATE TABLE IF NOT EXISTS seed_runs (
    name VARCHAR(100) PRIMARY KEY,
    ran_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);
  await runOnce(db, BACKFILL_SEED, backfillQrisFees);
  await runOnce(db, FREE_LIMIT_SEED, returnFeesWithinFreeLimit);
};

module.exports = { ensureOrderTotalsSchema };
