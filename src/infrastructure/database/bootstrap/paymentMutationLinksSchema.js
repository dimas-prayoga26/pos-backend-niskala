// history_payment_source_mutations: which way the money went, the saldo before
// each change, and what the money moved for as real foreign keys (2026-12-14):
//   direction           masuk (amount_in) or keluar (amount_out)
//   balance_before      the saldo before it (balance_after - amount_in + amount_out)
//   raw_purchase_id     the nota belanja bahan baku (history_stock_raw_purchases)
//   supply_purchase_id  the nota belanja perlengkapan (history_stock_supply_purchases)
//   order_id            the order the money came in from (orders)
// A saldo change pays or refunds a whole nota (its grand total, or the
// difference of an edited line), so it links the nota, not one of its items.
// reference_type says what happened; reference_id (the nota or order of any
// type, no foreign key) is gone once its ids are in the link columns. Runs
// after the purchase tables and orders exist; old rows are filled when a
// column is added.
const logger = require("../../../shared/logger");
const { LINK_COLUMNS } = require("../../../modules/paymentSources/paymentSource.ledger");

const MUTATIONS = "history_payment_source_mutations";

const LINKS = [
  { column: "raw_purchase_id", table: "history_stock_raw_purchases" },
  { column: "supply_purchase_id", table: "history_stock_supply_purchases" },
  { column: "order_id", table: "orders" },
].map((link) => ({
  ...link,
  referenceTypes: Object.keys(LINK_COLUMNS).filter((type) => LINK_COLUMNS[type] === link.column),
}));

const columnsOf = async (db, table) => {
  const [rows] = await db.query(
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ?`,
    [table]
  );
  return new Set(rows.map((row) => row.name));
};

const ensurePaymentMutationLinksSchema = async (db) => {
  const columns = await columnsOf(db, MUTATIONS);

  if (!columns.has("direction")) {
    await db.query(`ALTER TABLE ${MUTATIONS}
      ADD COLUMN direction ENUM('masuk', 'keluar') NOT NULL DEFAULT 'keluar' AFTER mutation_date`);
    await db.query(`UPDATE ${MUTATIONS} SET direction = 'masuk' WHERE amount_in > 0`);
  }

  if (!columns.has("balance_before")) {
    await db.query(`ALTER TABLE ${MUTATIONS}
      ADD COLUMN balance_before DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER amount_out`);
    await db.query(`UPDATE ${MUTATIONS} SET balance_before = balance_after - amount_in + amount_out`);
  }

  // raw_purchase_id, supply_purchase_id, order_id in that order after reference_type.
  let after = "reference_type";
  for (const { column, table, referenceTypes } of LINKS) {
    const previous = after;
    after = column;
    if (columns.has(column)) continue;
    await db.query(`ALTER TABLE ${MUTATIONS}
      ADD COLUMN ${column} INT UNSIGNED NULL AFTER ${previous},
      ADD CONSTRAINT fk_payment_source_mutations_${column}
        FOREIGN KEY (${column}) REFERENCES ${table}(id) ON DELETE SET NULL`);
    if (referenceTypes.length && columns.has("reference_id")) {
      await db.query(
        `UPDATE ${MUTATIONS} m
         JOIN ${table} p ON p.id = m.reference_id
         SET m.${column} = p.id
         WHERE m.reference_type IN (?)`,
        [referenceTypes]
      );
    }
  }

  await dropReferenceId(db, columns);
};

// reference_id goes when every row that has one links its nota or order. A row
// whose nota is gone would keep it, so the column stays then (nothing reads it).
const dropReferenceId = async (db, columns) => {
  if (!columns.has("reference_id")) return;
  const [[{ unlinked }]] = await db.query(
    `SELECT COUNT(*) AS unlinked FROM ${MUTATIONS}
     WHERE reference_id IS NOT NULL
       AND raw_purchase_id IS NULL AND supply_purchase_id IS NULL AND order_id IS NULL`
  );
  if (Number(unlinked)) {
    logger.warn("history_payment_source_mutations.reference_id kept: rows without a link", { unlinked: Number(unlinked) });
    return;
  }
  const [indexes] = await db.query(
    `SELECT DISTINCT index_name AS name FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = 'reference_id'`,
    [MUTATIONS]
  );
  for (const { name } of indexes) await db.query(`ALTER TABLE ${MUTATIONS} DROP INDEX \`${name}\``);
  await db.query(`ALTER TABLE ${MUTATIONS} DROP COLUMN reference_id`);
};

module.exports = { ensurePaymentMutationLinksSchema };
