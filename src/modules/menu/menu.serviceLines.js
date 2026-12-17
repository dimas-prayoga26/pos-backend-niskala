// Menu Items → "Tambah ke banyak menu": one bahan baku put in many menus at
// once (plastik, box, sedotan), used on Dine In, Take Away or every order
// (Dipakai saat). A menu that already has the bahan so keeps its own line.
const createHttpError = require("http-errors");
const { withTransaction } = require("../../infrastructure/database/pool");
const { refreshMenuCosts } = require("./menu.costs");
const { RECIPE_SCOPES } = require("../../infrastructure/database/bootstrap/recipeServiceSchema");

const roundQuantity = (value) => Math.round((Number(value) || 0) * 10000) / 10000;

const normalizeBulkInput = (input = {}) => {
  const stockItemId = Number(input.stockItemId);
  const quantity = roundQuantity(input.quantity);
  const appliesTo = String(input.appliesTo || "").trim();
  const menuItemIds = [
    ...new Set((Array.isArray(input.menuItemIds) ? input.menuItemIds : []).map(Number)),
  ].filter((id) => Number.isInteger(id) && id > 0);

  if (!Number.isInteger(stockItemId) || stockItemId <= 0) throw createHttpError(400, "Pilih bahan baku.");
  if (!(quantity > 0)) throw createHttpError(400, "Jumlah harus lebih dari 0.");
  if (!RECIPE_SCOPES.includes(appliesTo)) {
    throw createHttpError(400, "Pilih Dipakai saat: Semua, Dine In atau Take Away.");
  }
  if (!menuItemIds.length) throw createHttpError(400, "Pilih minimal satu menu.");

  return { stockItemId, quantity, appliesTo, menuItemIds };
};

// { added: [menu ids], skipped: [menu ids already having it] }.
const addServiceLineToMenus = (input) => {
  const { stockItemId, quantity, appliesTo, menuItemIds } = normalizeBulkInput(input);

  return withTransaction(async (connection) => {
    const [[stockItem]] = await connection.query("SELECT id FROM stock_raw_items WHERE id = ?", [stockItemId]);
    if (!stockItem) throw createHttpError(404, "Bahan baku tidak ditemukan.");

    // Ordinary menus only: a package (Kategori Promo) has no recipe of its own.
    const [menus] = await connection.query(
      `SELECT mi.id FROM menu_items mi
       JOIN categories c ON c.id = mi.category_id
       WHERE mi.id IN (?) AND COALESCE(c.is_bundle, FALSE) = FALSE`,
      [menuItemIds]
    );
    const [existing] = await connection.query(
      "SELECT menu_item_id FROM menu_item_recipes WHERE stock_item_id = ? AND applies_to = ? AND menu_item_id IN (?)",
      [stockItemId, appliesTo, menuItemIds]
    );
    const having = new Set(existing.map((row) => Number(row.menu_item_id)));
    const added = menus.map((row) => Number(row.id)).filter((id) => !having.has(id));

    if (added.length) {
      // Last in the menu's line order.
      await connection.query(
        `INSERT INTO menu_item_recipes (menu_item_id, stock_item_id, quantity, applies_to, sort_order)
         SELECT mi.id, ?, ?, ?,
                1 + GREATEST(
                  COALESCE((SELECT MAX(r.sort_order) FROM menu_item_recipes r WHERE r.menu_item_id = mi.id), 0),
                  COALESCE((SELECT MAX(sm.sort_order) FROM stock_semi_item_menus sm WHERE sm.menu_item_id = mi.id), 0)
                )
         FROM menu_items mi WHERE mi.id IN (?)`,
        [stockItemId, quantity, appliesTo, added]
      );
      await refreshMenuCosts(connection, { menuItemIds: added });
    }

    return { added, skipped: menuItemIds.filter((id) => !added.includes(id)) };
  });
};

module.exports = { addServiceLineToMenus, normalizeBulkInput };
