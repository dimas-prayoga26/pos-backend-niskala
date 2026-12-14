// Bahan baku (stock_raw_items). Bahan olahan: semi.repository.
const createHttpError = require("http-errors");
const { pool, withTransaction } = require("../../infrastructure/database/pool");
const { refreshMenuCosts } = require("../menu/menu.costs");
const {
  areConvertible,
  convertBetweenUnits,
} = require("../../shared/utils/units");

// Traffic-light status shown on the stock dashboard. Semi items are cooked
// rather than ordered, so they pass lowLabel "HARUS MASAK". Without a minimum
// (0) only an empty stock needs action: a stock of 1 (an AC, a tablet, a pack
// bought once) is fine, not "hampir habis".
const getStockStatus = (row, lowLabel = "HARUS ORDER") => {
  if (row.is_unlimited) return "BEBAS STOK";

  const stock = Number(row.stock || 0);
  const minimumStock = Number(row.minimum_stock || 0);
  if (minimumStock <= 0) return stock <= 0 ? lowLabel : "AMAN";
  const warningLimit = minimumStock + Math.max(1, minimumStock * 0.2);

  if (stock <= minimumStock) return lowLabel;
  if (stock <= warningLimit) return "HAMPIR HABIS";
  return "AMAN";
};

const mapStockItem = (row) => {
  if (!row) return null;

  return {
    _id: row.id,
    id: row.id,
    name: row.name,
    category: row.category,
    unit: row.unit,
    stock: Number(row.stock),
    minimumStock: Number(row.minimum_stock),
    averageCost: Number(row.unit_cost || 0),
    stockValue: Number(row.stock_value || 0),
    supplier: row.supplier || "",
    // Its own merk (Tambah / Edit Bahan); merkName only where the query joins merk.
    merkId: row.merk_id || null,
    merkName: row.merk_name || "",
    isUnlimited: Boolean(row.is_unlimited),
    // Bahan Resep: offered in the recipe editors (menu, bahan olahan).
    isRecipeIngredient: Boolean(row.is_recipe_ingredient),
    status: getStockStatus(row),
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

const findAll = async () => {
  const [rows] = await pool.query(
    `SELECT s.*, m.name AS merk_name
     FROM stock_raw_items s
     LEFT JOIN merk m ON m.id = s.merk_id
     WHERE s.is_active = TRUE
     ORDER BY s.name ASC`
  );

  return rows.map(mapStockItem);
};

const findById = async (id) => {
  const [rows] = await pool.query(
    `SELECT s.*, m.name AS merk_name
     FROM stock_raw_items s
     LEFT JOIN merk m ON m.id = s.merk_id
     WHERE s.id = ? LIMIT 1`,
    [id]
  );

  return mapStockItem(rows[0]);
};

// Names must be unique across bahan baku and bahan olahan, so a menu
// recipe never offers two items with the same name.
const isSemiItemName = async (name) => {
  const [rows] = await pool.query(
    "SELECT id FROM stock_semi_items WHERE name = ? LIMIT 1",
    [name]
  );

  return rows.length > 0;
};

const isHiddenName = async (name) => {
  const [rows] = await pool.query(
    "SELECT id FROM stock_raw_items WHERE name = ? AND is_active = FALSE LIMIT 1",
    [name]
  );

  return rows.length > 0;
};

const create = async ({
  name,
  category,
  unit,
  stock = 0,
  minimumStock = 0,
  supplier,
  isUnlimited = false,
  isRecipeIngredient = true,
  merkId = null,
}) => {
  const [result] = await pool.query(
    `INSERT INTO stock_raw_items
      (name, merk_id, category, unit, stock, minimum_stock, unit_cost, stock_value, supplier, is_unlimited, is_recipe_ingredient)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
    [name, merkId || null, category, unit, stock, minimumStock, supplier || null, isUnlimited ? 1 : 0, isRecipeIngredient ? 1 : 0]
  );

  return findById(result.insertId);
};

// Tambah Bahan with the name of a hidden bahan (is_active = 0) shows it again.
// Its unit, stock and COGS stay; kategori, minimum, supplier, Bahan Resep and
// merk (when the form has one) take the form's values. Null when no hidden
// bahan has that name.
const reactivateByName = async ({ name, category, minimumStock = 0, supplier, isRecipeIngredient = true, merkId }) => {
  const [result] = await pool.query(
    `UPDATE stock_raw_items
     SET is_active = TRUE,
         name = ?,
         category = ?,
         minimum_stock = ?,
         supplier = COALESCE(NULLIF(?, ''), supplier),
         is_recipe_ingredient = ?,
         merk_id = COALESCE(?, merk_id)
     WHERE name = ? AND is_active = FALSE`,
    [name, category, minimumStock, supplier || "", isRecipeIngredient ? 1 : 0, merkId || null, name]
  );
  if (!result.affectedRows) return null;

  const [rows] = await pool.query(
    "SELECT s.*, m.name AS merk_name FROM stock_raw_items s LEFT JOIN merk m ON m.id = s.merk_id WHERE s.name = ? LIMIT 1",
    [name]
  );
  return mapStockItem(rows[0]);
};

// stock_value for a new stock quantity at the exact unit cost (stock_value /
// stock) instead of the whole-rupiah unit_cost, so editing stock does not
// shift the asset value. It reads the old `stock`, so it must come before the
// `stock` assignment (MySQL applies SET assignments left to right). Takes the
// new stock twice. Used by supply.repository.
const RESCALED_STOCK_VALUE = `CASE
  WHEN stock > 0 AND stock_value > 0 THEN ROUND(stock_value * ? / stock, 2)
  ELSE ROUND(? * unit_cost, 2)
END`;

// Edit Bahan: nama, kategori, minimum, Bahan Resep and merk (merkId undefined
// keeps it, null clears it). Stok, COGS and supplier
// only change through Belanja / Penyesuaian Stok. A new satuan goes through
// Konversi Satuan (convertUnitIn, factor = 1 old unit in new units) first, so
// stok, COGS, recipes and purchase lines follow; minimumStock is then in the
// new satuan. Returns { item, conversion: { fromUnit, factor } | null }, or
// null when there is no such bahan.
const update = (id, { name, category, unit, minimumStock = 0, isRecipeIngredient = true, unitFactor, merkId }) =>
  withTransaction(async (connection) => {
    const [[current]] = await connection.query(
      "SELECT unit FROM stock_raw_items WHERE id = ? FOR UPDATE",
      [id]
    );
    if (!current) return null;

    const conversion =
      unitKey(unit) === unitKey(current.unit)
        ? null
        : await convertUnitIn(connection, id, { unit, factor: unitFactor });

    await connection.query(
      `UPDATE stock_raw_items
       SET name = ?, category = ?, minimum_stock = ?, is_recipe_ingredient = ?${merkId === undefined ? "" : ", merk_id = ?"}
       WHERE id = ?`,
      merkId === undefined
        ? [name, category, minimumStock, isRecipeIngredient ? 1 : 0, id]
        : [name, category, minimumStock, isRecipeIngredient ? 1 : 0, merkId, id]
    );

    const [[row]] = await connection.query(
      "SELECT s.*, m.name AS merk_name FROM stock_raw_items s LEFT JOIN merk m ON m.id = s.merk_id WHERE s.id = ?",
      [id]
    );
    return {
      item: mapStockItem(row),
      conversion: conversion && { fromUnit: conversion.fromUnit, factor: conversion.factor },
    };
  });

const updateCogs = async (id, { averageCost = 0, supplier }) => {
  const updated = await withTransaction(async (connection) => {
    const [result] = await connection.query(
      `UPDATE stock_raw_items
       SET unit_cost = ROUND(?),
           stock_value = ROUND(GREATEST(stock, 0) * ?, 2),
           supplier = COALESCE(NULLIF(?, ''), supplier)
       WHERE id = ?`,
      [averageCost, averageCost, supplier || "", id]
    );
    if (!result.affectedRows) return false;

    await refreshMenuCosts(connection, { stockItemIds: [id] });
    return true;
  });

  return updated ? findById(id) : null;
};

const remove = async (id) => {
  const [result] = await pool.query("DELETE FROM stock_raw_items WHERE id = ?", [
    id,
  ]);

  return result.affectedRows > 0;
};

// Menus whose recipe uses the stock item; menu_item_recipes rows block deleting it (ON DELETE RESTRICT).
const findRecipeMenuNames = async (id) => {
  const [rows] = await pool.query(
    `SELECT DISTINCT mi.name
     FROM menu_item_recipes r
     JOIN menu_items mi ON mi.id = r.menu_item_id
     WHERE r.stock_item_id = ?
     ORDER BY mi.name ASC`,
    [id]
  );

  return rows.map((row) => row.name);
};

// Semi items made from the stock item; they block deleting it (ON DELETE RESTRICT).
const findSemiItemNames = async (id) => {
  const [rows] = await pool.query(
    `SELECT DISTINCT ss.name
     FROM stock_semi_item_recipes sr
     JOIN stock_semi_items ss ON ss.id = sr.semi_item_id
     WHERE sr.stock_item_id = ?
     ORDER BY ss.name ASC`,
    [id]
  );

  return rows.map((row) => row.name);
};

// Every bahan baku used in a recipe: [{ stockItemId, menus, semiItems }], the
// names of the menus and of the bahan olahan whose recipe has it, A to Z.
const findUsage = async () => {
  const [[menuRows], [semiRows]] = await Promise.all([
    pool.query(
      `SELECT DISTINCT r.stock_item_id, mi.name
       FROM menu_item_recipes r
       JOIN menu_items mi ON mi.id = r.menu_item_id
       ORDER BY mi.name ASC`
    ),
    pool.query(
      `SELECT DISTINCT sr.stock_item_id, ss.name
       FROM stock_semi_item_recipes sr
       JOIN stock_semi_items ss ON ss.id = sr.semi_item_id
       ORDER BY ss.name ASC`
    ),
  ]);
  const usage = new Map();
  const entry = (id) => {
    if (!usage.has(id)) usage.set(id, { stockItemId: id, menus: [], semiItems: [] });
    return usage.get(id);
  };
  menuRows.forEach((row) => entry(row.stock_item_id).menus.push(row.name));
  semiRows.forEach((row) => entry(row.stock_item_id).semiItems.push(row.name));
  return [...usage.values()];
};

// Bahan baku used on a day (YYYY-MM-DD): sold (the recipe lines frozen on each
// nota, order_item_costs, per portion) and cooked (Catat Masak lines). A
// wastage is not a use. { totalCost, items: [{ stockItemId, name, unit,
// quantity, cost }] }, most rupiah first. The quantity is in the bahan's unit
// now; a line in a unit that no longer converts to it (Konversi Satuan with
// its own isi after the sale) adds its cost only.
const findUsageOn = async (date) => {
  const [[soldRows], [cookedRows]] = await Promise.all([
    pool.query(
      `SELECT c.stock_item_id, c.unit, SUM(c.quantity * oi.quantity) AS quantity, SUM(c.cost * oi.quantity) AS cost
       FROM order_item_costs c
       JOIN order_items oi ON oi.id = c.order_item_id
       JOIN orders o ON o.id = oi.order_id
       WHERE c.stock_item_id IS NOT NULL
         AND o.order_date >= ? AND o.order_date < DATE_ADD(?, INTERVAL 1 DAY)
       GROUP BY c.stock_item_id, c.unit`,
      [date, date]
    ),
    pool.query(
      `SELECT pi.stock_item_id, pi.unit, SUM(pi.quantity) AS quantity, SUM(pi.cost) AS cost
       FROM stock_semi_item_production_items pi
       JOIN stock_semi_item_productions p ON p.id = pi.production_id
       WHERE pi.stock_item_id IS NOT NULL
         AND p.produced_at >= ? AND p.produced_at < DATE_ADD(?, INTERVAL 1 DAY)
       GROUP BY pi.stock_item_id, pi.unit`,
      [date, date]
    ),
  ]);
  const lines = [...soldRows, ...cookedRows];
  if (!lines.length) return { totalCost: 0, items: [] };

  const [bahan] = await pool.query("SELECT id, name, unit FROM stock_raw_items WHERE id IN (?)", [
    [...new Set(lines.map((line) => line.stock_item_id))],
  ]);
  const usage = new Map(
    bahan.map((row) => [row.id, { stockItemId: row.id, name: row.name, unit: row.unit, quantity: 0, cost: 0 }])
  );
  lines.forEach((line) => {
    const item = usage.get(line.stock_item_id);
    if (!item) return;
    const from = unitKey(line.unit);
    const to = unitKey(item.unit);
    const quantity = Number(line.quantity) || 0;
    if (from === to) item.quantity += quantity;
    else if (areConvertible(from, to)) item.quantity += convertBetweenUnits(quantity, from, to);
    item.cost += Number(line.cost) || 0;
  });

  const items = [...usage.values()]
    .map((item) => ({
      ...item,
      quantity: Math.round(item.quantity * 1000) / 1000,
      cost: Math.round(item.cost * 100) / 100,
    }))
    .filter((item) => item.quantity > 0 || item.cost > 0)
    .sort((a, b) => b.cost - a.cost || b.quantity - a.quantity || a.name.localeCompare(b.name));
  const totalCost = Math.round(items.reduce((total, item) => total + item.cost, 0) * 100) / 100;
  return { totalCost, items };
};

// Bahan Resep on or off; null when there is no such bahan.
const setRecipeIngredient = async (id, isRecipeIngredient) => {
  const [result] = await pool.query("UPDATE stock_raw_items SET is_recipe_ingredient = ? WHERE id = ?", [
    isRecipeIngredient ? 1 : 0,
    id,
  ]);
  return result.affectedRows ? findById(id) : null;
};

const unitKey = (unit) => String(unit || "").trim().toLowerCase();

// Konversi Satuan: from now on the bahan is counted in another unit, 1 old unit =
// factor new units (1 galon = 19.000 ml); units the server converts (kg and
// gr, liter and ml) take their own factor. Everything kept in the bahan's unit
// follows, so nothing is worth more or less (stock_value and every cost stay):
// stok, minimum and COGS (unit_cost, whole rupiah); the recipes; the purchase
// lines (Masuk Stok, COGS Setelah, and the isi of a line bought in a unit that
// is no longer converted, e.g. "1 galon (isi 19.000 ml)", so it stays
// editable); the semi productions (their undo puts the bahan back). Sold
// orders keep their frozen HPP. Returns { item, fromUnit, factor }, or null.
// convertUnitIn runs in the caller's transaction (Edit Belanja, shopping.nota).
const convertUnitIn = async (connection, id, { unit, factor }) => {
  const [[current]] = await connection.query(
    "SELECT name, unit FROM stock_raw_items WHERE id = ? FOR UPDATE",
    [id]
  );
  if (!current) return null;

  const from = unitKey(current.unit);
  const to = unitKey(unit);
  if (from === to) throw createHttpError(400, `Satuan ${current.name} sudah ${to}.`);
  const ratio = areConvertible(from, to) ? convertBetweenUnits(1, from, to) : Number(factor);
  if (!(ratio > 0) || ratio > 1000000) {
    throw createHttpError(400, `Isi konversinya: 1 ${from} = berapa ${to}?`);
  }

  // The isi of each purchase line in the new unit, checked before anything changes.
  const [lines] = await connection.query(
    "SELECT id, unit, pack_size FROM history_stock_raw_purchase_items WHERE stock_item_id = ?",
    [id]
  );
  const packs = [];
  for (const line of lines) {
    const lineUnit = unitKey(line.unit);
    let packSize = null;
    if (line.pack_size != null) packSize = Number(line.pack_size) * ratio;
    else if (lineUnit !== to && !areConvertible(lineUnit, to)) {
      const inOldUnit = lineUnit === from ? 1 : areConvertible(lineUnit, from) ? convertBetweenUnits(1, lineUnit, from) : null;
      if (inOldUnit != null) packSize = inOldUnit * ratio;
    }
    if (packSize == null) continue;
    if (packSize < 0.001) {
      throw createHttpError(
        400,
        `${to} terlalu besar untuk riwayat belanja ${current.name}: 1 ${lineUnit} jadi kurang dari 0,001 ${to}. Pilih satuan yang lebih kecil.`
      );
    }
    packs.push([Math.round(packSize * 1000) / 1000, line.id]);
  }

  // unit_cost and stock_value read the old stock: they come before stock.
  await connection.query(
    `UPDATE stock_raw_items
     SET unit = ?,
         unit_cost = CASE
           WHEN stock > 0 AND stock_value > 0 THEN ROUND(stock_value / (stock * ?))
           ELSE ROUND(unit_cost / ?)
         END,
         stock = ROUND(stock * ?, 2),
         minimum_stock = ROUND(minimum_stock * ?, 2)
     WHERE id = ?`,
    [to, ratio, ratio, ratio, ratio, id]
  );
  await connection.query(
    "UPDATE menu_item_recipes SET quantity = ROUND(quantity * ?, 4) WHERE stock_item_id = ?",
    [ratio, id]
  );
  await connection.query(
    "UPDATE stock_semi_item_recipes SET quantity = ROUND(quantity * ?, 4) WHERE stock_item_id = ?",
    [ratio, id]
  );
  await connection.query(
    `UPDATE history_stock_raw_purchase_items
     SET stock_quantity = ROUND(stock_quantity * ?, 2),
         stock_unit = ?,
         stock_unit_cost = ROUND(stock_unit_cost / ?)
     WHERE stock_item_id = ?`,
    [ratio, to, ratio, id]
  );
  for (const [packSize, lineId] of packs) {
    await connection.query("UPDATE history_stock_raw_purchase_items SET pack_size = ? WHERE id = ?", [packSize, lineId]);
  }
  await connection.query(
    `UPDATE stock_semi_item_production_items
     SET quantity = quantity * ?, unit = ?, unit_cost = ROUND(unit_cost / ?)
     WHERE stock_item_id = ?`,
    [ratio, to, ratio, id]
  );
  await refreshMenuCosts(connection, { stockItemIds: [id] });

  const [[row]] = await connection.query("SELECT * FROM stock_raw_items WHERE id = ?", [id]);
  return { item: mapStockItem(row), fromUnit: from, factor: ratio };
};

const convertUnit = (id, options) => withTransaction((connection) => convertUnitIn(connection, id, options));

module.exports = {
  convertUnit,
  convertUnitIn,
  create,
  findAll,
  findById,
  findRecipeMenuNames,
  findSemiItemNames,
  findUsage,
  findUsageOn,
  getStockStatus,
  isHiddenName,
  isSemiItemName,
  reactivateByName,
  RESCALED_STOCK_VALUE,
  remove,
  setRecipeIngredient,
  update,
  updateCogs,
};
