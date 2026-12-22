// Belanja bahan baku: notas whose items are stock_raw_items. Saving, posting,
// drafts and line edits run through the nota engine (shopping.nota): posting
// creates missing items, raises stock, recomputes the moving average cost and
// the menu HPP, and posts the grand total as saldo keluar. request_id makes
// retries idempotent; see SHOPPING.md for the business rules.
const createError = require("http-errors");
const { pool } = require("../../infrastructure/database/pool");
const { refreshMenuCosts } = require("../menu/menu.costs");
const { convertUnitIn } = require("../stock/stock.repository");
const { REFERENCE_TYPES } = require("../paymentSources/paymentSource.ledger");
const { RECEIPT_TARGETS, attachmentUrl } = require("./shopping.attachments");
const { createNotaEngine, dateRange, itemFilter, merkFields, parseJson } = require("./shopping.nota");
const { clean, normalizePurchase, number, stockQuantityValue } = require("./shopping.validation");

const snapshotItem = row => ({
  id: row.id,
  purchaseId: row.purchase_id,
  stockItemId: row.stock_item_id,
  itemName: row.item_name,
  quantity: Number(row.quantity),
  unit: row.unit,
  // Isi per kemasan, in the stock unit.
  ...(row.pack_size != null && { packSize: Number(row.pack_size) }),
  unitPrice: Number(row.unit_price),
  total: Number(row.total),
  ...(row.note && { note: row.note }),
  stockQuantity: stockQuantityValue(row.stock_quantity),
  stockUnit: row.stock_unit,
  stockAverageCost: Number(row.stock_unit_cost || 0),
  stockValueAfter: Number(row.stock_value_after || 0),
});
// A new name may not be a bahan olahan or perlengkapan.
const checkNewItem = async (connection, { itemName }) => {
  const name = clean(itemName, 150, "Nama barang");
  const [semiRows] = await connection.query("SELECT id FROM stock_semi_items WHERE name = ?", [name]);
  if (semiRows.length) throw createError(400, `${name} adalah bahan olahan, stoknya dari Catat Masak. Belanjakan bahan bakunya.`);
  const [supplyRows] = await connection.query("SELECT id FROM stock_supply_items WHERE name = ?", [name]);
  if (supplyRows.length) throw createError(400, `${name} sudah tercatat sebagai barang Lainnya. Pilih Jenis Belanja Lainnya.`);
  const [[existing]] = await connection.query("SELECT is_active FROM stock_raw_items WHERE name = ?", [name]);
  if (existing && !existing.is_active) throw createError(409, `${name} sudah ada tetapi tidak aktif. Aktifkan lewat Stok Bahan → Tambah Bahan dengan nama yang sama.`);
};

const RAW_NOTA = {
  kind: "raw",
  label: "belanja",
  purchases: "history_stock_raw_purchases",
  items: "history_stock_raw_purchase_items",
  attachments: RECEIPT_TARGETS.raw.attachments,
  attachmentUrl: RECEIPT_TARGETS.raw.url,
  stockTable: "stock_raw_items",
  itemFk: "stock_item_id",
  itemIdKey: "stockItemId",
  referenceTypes: {
    purchase: REFERENCE_TYPES.purchase,
    edit: REFERENCE_TYPES.purchaseEdit,
    delete: REFERENCE_TYPES.purchaseDelete,
  },
  normalize: normalizePurchase,
  ledgerNote: (id, supplierName) => `Belanja #${id} - ${supplierName}`,
  missingUnitMessage: name => `Lengkapi satuan ${name} di Stok → Bahan Baku terlebih dahulu.`,
  unlinkedMessage: "Item belanja ini tidak terhubung ke stok.",
  stockMissingMessage: "Barang stok tidak ditemukan.",
  checkNewItem,
  // The unit is set by the first posted purchase.
  createItem: async (connection, line) => {
    await checkNewItem(connection, { itemName: line.item_name });
    await connection.query(`INSERT INTO stock_raw_items (name, category, unit, stock, minimum_stock)
      VALUES (?, 'Umum', '', 0, 0) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`, [line.item_name]);
    const [[row]] = await connection.query("SELECT id FROM stock_raw_items WHERE name = ?", [line.item_name]);
    return row.id;
  },
  afterStock: (connection, stockItemIds) => refreshMenuCosts(connection, { stockItemIds }),
  convertStockUnit: convertUnitIn,
  logTable: "history_stock_raw_purchase_item_logs",
  snapshotLine: snapshotItem,
};

const createShoppingService = (db, { receiptDir } = {}) => {
  const nota = createNotaEngine(db, { ...RAW_NOTA, receiptDir });
  const suppliers = async () => (await db.query("SELECT id, name FROM suplier ORDER BY name"))[0];
  // Merk of both kinds of belanja, for the Merk of each line in Tambah Belanja.
  // rawItemIds / supplyItemIds: the barang each merk was bought for (posted
  // notas), so the form offers a barang's own merk first.
  const merks = async () => {
    const [[rows], [bought]] = await Promise.all([
      db.query("SELECT id, name FROM merk ORDER BY name"),
      db.query(
        `SELECT DISTINCT 'raw' AS kind, i.merk_id, i.stock_item_id AS item_id
           FROM history_stock_raw_purchase_items i
           JOIN history_stock_raw_purchases p ON p.id = i.purchase_id AND p.status = 'posted'
          WHERE i.merk_id IS NOT NULL AND i.stock_item_id IS NOT NULL
         UNION
         SELECT DISTINCT 'supply', i.merk_id, i.supply_item_id
           FROM history_stock_supply_purchase_items i
           JOIN history_stock_supply_purchases p ON p.id = i.purchase_id AND p.status = 'posted'
          WHERE i.merk_id IS NOT NULL AND i.supply_item_id IS NOT NULL
         ORDER BY item_id`
      ),
    ]);
    const byMerk = new Map(rows.map(row => [row.id, { id: row.id, name: row.name, rawItemIds: [], supplyItemIds: [] }]));
    bought.forEach(({ kind, merk_id: merkId, item_id: itemId }) => {
      byMerk.get(merkId)?.[kind === "raw" ? "rawItemIds" : "supplyItemIds"].push(itemId);
    });
    return [...byMerk.values()];
  };
  const saveSupplier = async ({ id, name }) => {
    name = clean(name, 150, "Nama suplier");
    try {
      if (id != null) {
        id = number(id, 1, 4294967295, 0, "ID suplier");
        const [result] = await db.query("UPDATE suplier SET name = ? WHERE id = ?", [name, id]);
        if (!result.affectedRows) throw createError(404, "Suplier tidak ditemukan.");
      } else {
        const [result] = await db.query("INSERT INTO suplier (name) VALUES (?)", [name]);
        id = result.insertId;
      }
      return { id, name };
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") throw createError(409, "Nama suplier sudah digunakan. Pilih nama lain atau ubah suplier yang sudah ada.");
      throw error;
    }
  };
  // Only a suplier no nota (posted or draft, bahan baku or Lainnya) uses: the
  // notas keep it (suplier_id ON DELETE RESTRICT).
  const removeSupplier = async (id) => {
    id = number(id, 1, 4294967295, 0, "ID suplier");
    const [[supplier]] = await db.query(
      `SELECT name,
         (SELECT COUNT(*) FROM history_stock_raw_purchases WHERE suplier_id = s.id)
         + (SELECT COUNT(*) FROM history_stock_supply_purchases WHERE suplier_id = s.id) AS notas
       FROM suplier s WHERE id = ?`,
      [id]
    );
    if (!supplier) throw createError(404, "Suplier tidak ditemukan.");
    const inUse = () =>
      createError(409, `${supplier.name} dipakai di ${Number(supplier.notas) || "beberapa"} nota belanja, jadi tidak bisa dihapus. Ganti namanya lewat Ubah.`);
    if (Number(supplier.notas) > 0) throw inUse();
    try {
      await db.query("DELETE FROM suplier WHERE id = ?", [id]);
    } catch (error) {
      if (error.code === "ER_ROW_IS_REFERENCED_2") throw inUse();
      throw error;
    }
    return { id, name: supplier.name };
  };
  // itemId keeps one bahan baku: its detail (COGS, riwayat, log) opened from a
  // line of the Per Nota history. from/to keep a period (dateRange).
  const list = async ({ page = 1, search = "", itemId = "", from, to } = {}) => {
    page = Math.max(1, Math.floor(Number(page) || 1));
    const keyword = `%${String(search).slice(0,150)}%`;
    const stockItemId = itemFilter(itemId);
    const period = dateRange({ from, to });
    const params = [keyword, keyword, ...(stockItemId ? [stockItemId] : []), ...period.params];
    // Drafts are listed separately (listDrafts) until they are posted.
    const where = `WHERE p.status = 'posted' AND (p.suplier_name LIKE ? OR EXISTS (SELECT 1 FROM history_stock_raw_purchase_items i WHERE i.purchase_id = p.id AND i.item_name LIKE ?))${stockItemId ? " AND EXISTS (SELECT 1 FROM history_stock_raw_purchase_items fi WHERE fi.purchase_id = p.id AND fi.stock_item_id = ?)" : ""}${period.sql}`;
    const itemWhere = `WHERE p.status = 'posted' AND (p.suplier_name LIKE ? OR i.item_name LIKE ? OR m.name LIKE ?)${stockItemId ? " AND i.stock_item_id = ?" : ""}${period.sql}`;
    const [[count]] = await db.query(`SELECT COUNT(*) AS total FROM history_stock_raw_purchases p ${where}`, params);
    const [rows] = await db.query(`SELECT p.* FROM history_stock_raw_purchases p ${where} ORDER BY p.purchase_date DESC, p.id DESC LIMIT 10 OFFSET ?`, [...params, (page-1)*10]);
    if (rows.length) {
      const [items] = await db.query(`SELECT * FROM history_stock_raw_purchase_items WHERE purchase_id IN (${rows.map(()=>"?").join(",")}) ORDER BY id`, rows.map(row=>row.id));
      rows.forEach(row => { delete row.payload_hash; delete row.request_id; row.items = items.filter(item=>item.purchase_id===row.id); });
    }
    const [itemRows] = await db.query(
      `SELECT
         i.*,
         p.purchase_date,
         p.suplier_name,
         p.payment_method,
         p.note,
         i.note AS item_note,
         si.stock,
         si.unit AS current_unit,
         si.unit_cost,
         si.stock_value,
         m.name AS merk_name
       FROM history_stock_raw_purchase_items i
       JOIN history_stock_raw_purchases p ON p.id = i.purchase_id
       LEFT JOIN stock_raw_items si ON si.id = i.stock_item_id
       LEFT JOIN merk m ON m.id = i.merk_id
       ${itemWhere}
       ORDER BY i.item_name ASC, p.purchase_date DESC, p.id DESC, i.id DESC`,
      [keyword, keyword, keyword, ...(stockItemId ? [stockItemId] : []), ...period.params]
    );
    const attachmentsByPurchase = new Map();
    const purchaseIds = [...new Set([...rows.map(row => row.id), ...itemRows.map(row => row.purchase_id)])];
    if (purchaseIds.length) {
      const [attachments] = await db.query(
        `SELECT id, purchase_id, original_name, created_at
         FROM history_stock_raw_purchase_attachments
         WHERE purchase_id IN (${purchaseIds.map(() => "?").join(",")})
         ORDER BY id`,
        purchaseIds
      );
      attachments.forEach(attachment => {
        const list = attachmentsByPurchase.get(attachment.purchase_id) || [];
        list.push({
          id: attachment.id,
          url: attachmentUrl(attachment.id),
          name: attachment.original_name,
          createdAt: attachment.created_at,
        });
        attachmentsByPurchase.set(attachment.purchase_id, list);
      });
    }
    rows.forEach(row => { row.attachments = attachmentsByPurchase.get(row.id) || []; });
    const groupedItems = Array.from(
      itemRows.reduce((groups, row) => {
        const key = row.stock_item_id ? `stock:${row.stock_item_id}` : `name:${row.item_name.toLowerCase()}`;

        if (!groups.has(key)) {
          groups.set(key, {
            stockItemId: row.stock_item_id,
            itemName: row.item_name,
            stock: row.stock == null ? null : Number(row.stock),
            stockUnit: row.current_unit || row.stock_unit,
            averageCost: Number(row.unit_cost || 0),
            stockValue: Number(row.stock_value || 0),
            purchaseCount: 0,
            histories: [],
          });
        }

        const group = groups.get(key);
        group.purchaseCount += 1;
        group.histories.push({
          id: row.id,
          purchaseId: row.purchase_id,
          itemName: row.item_name,
          ...merkFields(row),
          purchaseDate: row.purchase_date,
          supplierName: row.suplier_name,
          paymentMethod: row.payment_method,
          note: row.note || "",
          // The catatan of this barang (note is the nota's).
          ...(row.item_note && { itemNote: row.item_note }),
          quantity: Number(row.quantity),
          unit: row.unit,
          ...(row.pack_size != null && { packSize: Number(row.pack_size) }),
          unitPrice: Number(row.unit_price),
          total: Number(row.total),
          costTotal: Number(row.cost_total ?? row.total),
          stockQuantity: stockQuantityValue(row.stock_quantity),
          stockUnit: row.stock_unit,
          stockAverageCost: Number(row.stock_unit_cost || 0),
          stockValueAfter: Number(row.stock_value_after || 0),
          attachments: attachmentsByPurchase.get(row.purchase_id) || [],
        });

        return groups;
      }, new Map()).values()
    );
    const stockIds = groupedItems
      .map(group => group.stockItemId)
      .filter(Boolean);
    const logsByStockId = new Map();

    if (stockIds.length) {
      const [logs] = await db.query(
        `SELECT *
         FROM history_stock_raw_purchase_item_logs
         WHERE stock_item_id IN (${stockIds.map(() => "?").join(",")})
         ORDER BY created_at DESC, id DESC
         LIMIT 200`,
        stockIds
      );

      logs.forEach(log => {
        const list = logsByStockId.get(log.stock_item_id) || [];
        list.push({
          id: log.id,
          purchaseItemId: log.purchase_item_id,
          purchaseId: log.purchase_id,
          stockItemId: log.stock_item_id,
          itemName: log.item_name,
          action: log.action,
          oldData: parseJson(log.old_data),
          newData: parseJson(log.new_data),
          userId: log.user_id,
          userName: log.user_name || "Admin",
          createdAt: log.created_at,
        });
        logsByStockId.set(log.stock_item_id, list);
      });
    }

    groupedItems.forEach(group => {
      group.logs = logsByStockId.get(group.stockItemId) || [];
    });
    const groupTotal = groupedItems.length;
    const itemGroups = groupedItems.slice((page - 1) * 10, page * 10);
    // TOTAL PENGELUARAN of the Per Item view: what every matching line cost
    // (cost_total, its share of ongkir/diskon/PPN included), on all pages.
    const totalSpending = Math.round(itemRows.reduce((sum, row) => sum + Number(row.cost_total ?? row.total), 0) * 100) / 100;

    return { purchases: rows, total: Number(count.total), itemGroups, groupTotal, totalSpending, page };
  };
  return {
    suppliers,
    merks,
    saveSupplier,
    removeSupplier,
    save: nota.create,
    updateDraft: nota.updateDraft,
    removeDraft: nota.removeDraft,
    listDrafts: nota.listDrafts,
    listNotas: nota.listPosted,
    // The engine itself, for the Semua history (shopping.belanja).
    notaEngine: nota,
    updateItem: nota.updateItem,
    deleteItem: nota.deleteItem,
    list,
  };
};

module.exports = { ...createShoppingService(pool), createShoppingService };
