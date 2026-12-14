// The only code that changes a payment source's balance. Every change is one
// history_payment_source_mutations row (saldo masuk or saldo keluar, and the
// saldo after it), written in the caller's transaction.
const createError = require("http-errors");
const { roundCurrency } = require("../../shared/utils/money");

const REFERENCE_TYPES = {
  manual: "manual",
  purchase: "purchase",
  purchaseEdit: "purchase_edit",
  purchaseDelete: "purchase_delete",
  // Belanja perlengkapan (history_stock_supply_purchases).
  supplyPurchase: "supply_purchase",
  supplyPurchaseEdit: "supply_purchase_edit",
  supplyPurchaseDelete: "supply_purchase_delete",
  // Uang masuk from an order (orders), once orders post to a source.
  order: "order",
};

// The foreign key a reference type fills with its referenceId: the nota
// belanja it pays or refunds. A manual change links nothing; money in from an
// order passes orderId.
const LINK_COLUMNS = {
  [REFERENCE_TYPES.purchase]: "raw_purchase_id",
  [REFERENCE_TYPES.purchaseEdit]: "raw_purchase_id",
  [REFERENCE_TYPES.purchaseDelete]: "raw_purchase_id",
  [REFERENCE_TYPES.supplyPurchase]: "supply_purchase_id",
  [REFERENCE_TYPES.supplyPurchaseEdit]: "supply_purchase_id",
  [REFERENCE_TYPES.supplyPurchaseDelete]: "supply_purchase_id",
  [REFERENCE_TYPES.order]: "order_id",
};

// amount > 0 is saldo masuk, amount < 0 saldo keluar. The balance may go
// below zero: the money has already left, the saldo shows what to top up.
const postMutation = async (
  connection,
  { sourceId, amount, date, referenceType, referenceId = null, note = "", userId = null }
) => {
  const [[source]] = await connection.query(
    "SELECT id, name, balance FROM meta_data_payment_source WHERE id = ? FOR UPDATE",
    [sourceId]
  );
  if (!source) throw createError(404, "Sumber pembayaran tidak ditemukan.");

  const value = roundCurrency(amount);
  const balanceBefore = roundCurrency(source.balance);
  const balance = roundCurrency(balanceBefore + value);
  const linkColumn = LINK_COLUMNS[referenceType];
  await connection.query("UPDATE meta_data_payment_source SET balance = ? WHERE id = ?", [balance, source.id]);
  const [result] = await connection.query(
    `INSERT INTO history_payment_source_mutations
      (payment_source_id, mutation_date, direction, amount_in, amount_out, balance_before, balance_after,
       reference_type, raw_purchase_id, supply_purchase_id, order_id, note, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      source.id,
      date,
      value > 0 ? "masuk" : "keluar",
      Math.max(value, 0),
      Math.max(-value, 0),
      balanceBefore,
      balance,
      referenceType,
      linkColumn === "raw_purchase_id" ? referenceId : null,
      linkColumn === "supply_purchase_id" ? referenceId : null,
      linkColumn === "order_id" ? referenceId : null,
      String(note || "").slice(0, 255),
      userId || null,
    ]
  );

  return { id: result.insertId, sourceId: source.id, sourceName: source.name, balance };
};

// The source a purchase was paid from, or null for purchases saved before
// payment sources existed (those never moved a balance). referenceType tells
// belanja bahan baku (purchase) from belanja perlengkapan (supply_purchase).
const findPurchaseSourceId = async (connection, purchaseId, referenceType = REFERENCE_TYPES.purchase) => {
  const [[row]] = await connection.query(
    `SELECT payment_source_id FROM history_payment_source_mutations
     WHERE reference_type = ? AND ${LINK_COLUMNS[referenceType]} = ?
     ORDER BY id LIMIT 1`,
    [referenceType, purchaseId]
  );
  return row?.payment_source_id || null;
};

module.exports = { LINK_COLUMNS, REFERENCE_TYPES, findPurchaseSourceId, postMutation };
