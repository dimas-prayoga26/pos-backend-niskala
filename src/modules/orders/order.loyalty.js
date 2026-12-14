// What the loyalty app hears of an order (modules/loyalty). Loyalty no longer
// reads the POS database, so the stamp request carries the order's facts;
// orders.loyalty_synced_at says loyalty has answered for the order's stamp.
const { pool } = require("../../infrastructure/database/pool");

// The order with its lines summed: all of them, and those of a Kategori Promo
// (categories.is_bundle), which earn no stamp. null when the order is gone.
const findLoyaltyOrder = async (orderId, db = pool) => {
  const [rows] = await db.query(
    // total_with_tax: what was paid (the loyalty app keeps this name).
    `SELECT o.id, o.order_code, o.order_type, o.order_date, o.customer_name, o.customer_phone,
            (o.net_total + o.qris_fee) AS total_with_tax,
            COALESCE(SUM(oi.price), 0) AS lines_total,
            COALESCE(SUM(CASE WHEN c.is_bundle = 1 THEN oi.price ELSE 0 END), 0) AS bundle_lines_total,
            COALESCE(SUM(CASE WHEN c.is_bundle = 1 THEN 1 ELSE 0 END), 0) AS bundle_lines
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
     LEFT JOIN categories c ON c.id = mi.category_id
     WHERE o.id = ?
     GROUP BY o.id`,
    [orderId]
  );
  return rows[0] || null;
};

// Loyalty answered for its stamp (given, already given, or refused by a rule).
const markLoyaltySynced = async (orderId, db = pool) => {
  await db.query("UPDATE orders SET loyalty_synced_at = NOW() WHERE id = ? AND loyalty_synced_at IS NULL", [orderId]);
};

// Offline orders with a phone that loyalty has not answered for, oldest
// first: saved in the last `days` days, and over a minute ago (the stamp
// asked for right after saving may still be on its way).
const findUnsyncedLoyaltyOrderIds = async ({ days, limit }, db = pool) => {
  const [rows] = await db.query(
    `SELECT id FROM orders
     WHERE loyalty_synced_at IS NULL
       AND order_date >= NOW() - INTERVAL ? DAY
       AND order_date < NOW() - INTERVAL 1 MINUTE
       AND order_type = 'Offline'
       AND TRIM(COALESCE(customer_phone, '')) <> ''
     ORDER BY order_date ASC, id ASC
     LIMIT ?`,
    [days, limit]
  );
  return rows.map((row) => Number(row.id));
};

module.exports = { findLoyaltyOrder, findUnsyncedLoyaltyOrderIds, markLoyaltySynced };
