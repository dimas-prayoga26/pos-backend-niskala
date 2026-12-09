// orders.loyalty_synced_at: when the loyalty app answered for the order's
// stamp (given, already given, or refused by its rules). NULL: not asked
// yet, or loyalty was down; modules/loyalty/loyalty.sync asks again for the
// recent ones (the index serves its "NULL, saved since" lookup). Orders saved
// before it stay NULL too, and are asked again once: loyalty answers "already
// stamped" for those it has.
const ensureLoyaltySyncSchema = async (db) => {
  const [columns] = await db.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'orders' AND column_name = 'loyalty_synced_at'`
  );
  if (columns.length) return;

  await db.query(
    `ALTER TABLE orders
     ADD COLUMN loyalty_synced_at DATETIME NULL,
     ADD INDEX idx_orders_loyalty_sync (loyalty_synced_at, order_date)`
  );
};

module.exports = { ensureLoyaltySyncSchema };
