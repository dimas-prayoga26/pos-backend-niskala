// Nota footer and drafts for both kinds of belanja (see shopping.nota):
//   status             draft (moves nothing yet) or posted
//   payment_source_id  the source the grand total is taken from when posted
//   subtotal, shipping_cost, discount_type/value/amount, tax_percent/amount
//                      Ringkasan: total = subtotal - discount + tax + ongkir
//   posted_at/by       who posted (approved) the nota
//   items.cost_total   the line's amount plus its share of ongkir/PPN minus
//                      diskon; this is what enters stock and COGS
//   items.pack_size    isi per kemasan: a line bought by the package (1 dus)
//                      adds quantity x pack_size of its stock_unit (24 botol)
//   items.note         catatan of one barang ('' for none)
// Runs after the payment source and perlengkapan tables exist.
const NOTA_TABLES = [
  {
    prefix: "raw",
    purchases: "history_stock_raw_purchases",
    items: "history_stock_raw_purchase_items",
    referenceType: "purchase",
  },
  {
    prefix: "supply",
    purchases: "history_stock_supply_purchases",
    items: "history_stock_supply_purchase_items",
    referenceType: "supply_purchase",
  },
];

const columnsOf = async (db, table) => {
  const [rows] = await db.query(
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ?`,
    [table]
  );
  return new Set(rows.map((row) => row.name));
};

const ensureNotaSchema = async (db) => {
  for (const { prefix, purchases, items, referenceType } of NOTA_TABLES) {
    // One ALTER (atomic), so the one-time backfill below runs exactly once.
    if (!(await columnsOf(db, purchases)).has("subtotal")) {
      await db.query(`ALTER TABLE ${purchases}
        ADD COLUMN payment_source_id INT UNSIGNED NULL AFTER payment_method,
        ADD COLUMN subtotal DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER note,
        ADD COLUMN shipping_cost DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER subtotal,
        ADD COLUMN discount_type VARCHAR(10) NOT NULL DEFAULT 'amount' AFTER shipping_cost,
        ADD COLUMN discount_value DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER discount_type,
        ADD COLUMN discount_amount DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER discount_value,
        ADD COLUMN tax_percent DECIMAL(5,2) NOT NULL DEFAULT 0 AFTER discount_amount,
        ADD COLUMN tax_amount DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER tax_percent,
        ADD COLUMN status VARCHAR(10) NOT NULL DEFAULT 'posted' AFTER total,
        ADD COLUMN posted_at TIMESTAMP NULL AFTER created_at,
        ADD COLUMN posted_by INT UNSIGNED NULL AFTER posted_at,
        ADD INDEX idx_${prefix}_purchases_status (status, purchase_date, id),
        ADD CONSTRAINT fk_${prefix}_purchases_payment_source
          FOREIGN KEY (payment_source_id) REFERENCES meta_data_payment_source(id) ON DELETE SET NULL,
        ADD CONSTRAINT fk_${prefix}_purchases_posted_by
          FOREIGN KEY (posted_by) REFERENCES users(id) ON DELETE SET NULL`);
      // Notas saved before had no footer and were posted when saved.
      await db.query(`UPDATE ${purchases} SET subtotal = total, posted_at = created_at, posted_by = created_by`);
      // Mutations had reference_id until 2026-12-14 (paymentMutationLinksSchema).
      if ((await columnsOf(db, "history_payment_source_mutations")).has("reference_id")) {
        await db.query(
          `UPDATE ${purchases} p
           JOIN history_payment_source_mutations m ON m.reference_type = ? AND m.reference_id = p.id
           SET p.payment_source_id = m.payment_source_id`,
          [referenceType]
        );
      }
    }
    if (!(await columnsOf(db, items)).has("cost_total")) {
      await db.query(`ALTER TABLE ${items} ADD COLUMN cost_total DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER total`);
      await db.query(`UPDATE ${items} SET cost_total = total`);
    }
    if (!(await columnsOf(db, items)).has("pack_size")) {
      await db.query(`ALTER TABLE ${items} ADD COLUMN pack_size DECIMAL(12,3) NULL AFTER unit`);
    }
    if (!(await columnsOf(db, items)).has("note")) {
      await db.query(`ALTER TABLE ${items} ADD COLUMN note VARCHAR(255) NOT NULL DEFAULT '' AFTER total`);
    }
  }

  // belanja_key: the two nota of one belanja (its bahan baku and its barang
  // Lainnya, saved together from Tambah Belanja) share it, so the Semua
  // history shows them as one struk. NULL for a nota on its own.
  let addedBelanjaKey = false;
  for (const { prefix, purchases } of NOTA_TABLES) {
    if (!(await columnsOf(db, purchases)).has("belanja_key")) {
      await db.query(`ALTER TABLE ${purchases}
        ADD COLUMN belanja_key VARCHAR(64) NULL AFTER request_id,
        ADD INDEX idx_${prefix}_purchases_belanja (belanja_key)`);
      addedBelanjaKey = true;
    }
  }
  if (addedBelanjaKey) await linkSplitBelanja(db);
};

// Once, when belanja_key arrives: the belanja the form saved in two parts
// before it (Kategori per baris, since 2026-12-16). A pair is a bahan baku and
// a barang Lainnya nota made from the form (a 32-hex requestId, never an
// import) on the same day, toko, sumber and user, within two minutes; one that
// could pair with more than one other is left alone.
const SPLIT_FORM_SINCE = "2026-12-16 00:00:00";
const FORM_REQUEST_ID = "^[0-9a-f]{32}$";
const linkSplitBelanja = async (db) => {
  const [pairs] = await db.query(
    `SELECT r.id AS rawId, s.id AS supplyId
     FROM history_stock_raw_purchases r
     JOIN history_stock_supply_purchases s
       ON s.purchase_date = r.purchase_date AND s.suplier_id = r.suplier_id
      AND s.payment_source_id <=> r.payment_source_id AND s.created_by <=> r.created_by
      AND ABS(TIMESTAMPDIFF(SECOND, s.created_at, r.created_at)) <= 120
     WHERE r.belanja_key IS NULL AND s.belanja_key IS NULL
       AND r.created_at >= ? AND s.created_at >= ?
       AND r.request_id REGEXP ? AND s.request_id REGEXP ?`,
    [SPLIT_FORM_SINCE, SPLIT_FORM_SINCE, FORM_REQUEST_ID, FORM_REQUEST_ID]
  );
  const counts = (key) => pairs.reduce((map, pair) => map.set(pair[key], (map.get(pair[key]) || 0) + 1), new Map());
  const raws = counts("rawId");
  const supplies = counts("supplyId");
  for (const { rawId, supplyId } of pairs) {
    if (raws.get(rawId) !== 1 || supplies.get(supplyId) !== 1) continue;
    const key = `belanja-${rawId}-${supplyId}`;
    await db.query("UPDATE history_stock_raw_purchases SET belanja_key = ? WHERE id = ? AND belanja_key IS NULL", [key, rawId]);
    await db.query("UPDATE history_stock_supply_purchases SET belanja_key = ? WHERE id = ? AND belanja_key IS NULL", [key, supplyId]);
  }
};

module.exports = { ensureNotaSchema };
