// Bahan olahan swapped in a menu (menu_item_semi_substitutes): a menu made
// with Nasi Putih may be sold with Nasi Daun Jeruk instead, extra_price more.
// Each menu sets its own in Komposisi Bahan (a bahan olahan line's Pilihan),
// so the price may differ per menu. A swapped line keeps the menu's quantity
// and takes it from the substitute, so stock and HPP follow the bahan the
// customer got.
const createHttpError = require("http-errors");

// Substitutes of the menus' bahan olahan (active ones), in their order, with
// what a recipe line needs to price and move them.
const findSubstituteRows = async (db, menuItemIds) => {
  if (!menuItemIds.length) return [];

  const [rows] = await db.query(
    `SELECT s.menu_item_id, s.semi_item_id, s.substitute_semi_item_id, s.extra_price,
            t.name, t.unit, t.stock, t.unit_cost
     FROM menu_item_semi_substitutes s
     JOIN stock_semi_items t ON t.id = s.substitute_semi_item_id AND t.is_active = TRUE
     WHERE s.menu_item_id IN (?)
     ORDER BY s.sort_order ASC, s.id ASC`,
    [menuItemIds]
  );
  return rows;
};

const lineCost = (quantity, unitCost) => Math.round((Number(quantity) || 0) * (Number(unitCost) || 0));

// The substitutes of one recipe line (a findRecipeLines row), from
// findSubstituteRows.
const substitutesOfLine = (row, substituteRows) =>
  substituteRows.filter(
    (substitute) =>
      Number(substitute.menu_item_id) === Number(row.menu_item_id) &&
      Number(substitute.semi_item_id) === Number(row.semi_item_id)
  );

// The menu's bahan olahan lines that have substitutes (findRecipeLines rows of
// one menu), each with its options and the menu's HPP with that option.
const buildIngredientChoices = (menuHpp, recipeRows, substituteRows) =>
  recipeRows
    .filter((row) => row.kind === "semi")
    .map((row) => {
      const options = substitutesOfLine(row, substituteRows).map((substitute) => ({
        semiItemId: substitute.substitute_semi_item_id,
        name: substitute.name,
        extraPrice: Number(substitute.extra_price) || 0,
        hppCost: Math.max(
          (Number(menuHpp) || 0) - (Number(row.line_cost) || 0) + lineCost(row.quantity, substitute.unit_cost),
          0
        ),
      }));

      return options.length
        ? {
            semiItemId: row.semi_item_id,
            name: row.name,
            quantity: Number(row.quantity) || 0,
            unit: row.unit,
            options,
          }
        : null;
    })
    .filter(Boolean);

// A semi line's substitutes for the menu form ([{ semiItemId, name,
// extraPrice }]); the form sends them back the same way.
const ingredientSubstitutes = (row, substituteRows) =>
  substitutesOfLine(row, substituteRows).map((substitute) => ({
    semiItemId: substitute.substitute_semi_item_id,
    name: substitute.name,
    extraPrice: Number(substitute.extra_price) || 0,
  }));

// The Pilihan of a recipe line as sent by the menu form: other bahan
// olahan, each once, extraPrice whole rupiah (never negative).
const normalizeSubstitutes = (semiItemId, substitutes) => {
  const byId = new Map();
  for (const substitute of Array.isArray(substitutes) ? substitutes : []) {
    const id = Number(substitute?.semiItemId) || 0;
    if (id <= 0 || id === Number(semiItemId) || byId.has(id)) continue;
    byId.set(id, { semiItemId: id, extraPrice: Math.max(Math.round(Number(substitute?.extraPrice) || 0), 0) });
  }
  return [...byId.values()];
};

// Replaces the menu's Pilihan with those of its bahan olahan lines
// (normalizeIngredients rows with substitutes). Throws 400 when one is not an
// active bahan olahan.
const replaceMenuSubstitutes = async (connection, menuItemId, semiRows) => {
  await connection.query("DELETE FROM menu_item_semi_substitutes WHERE menu_item_id = ?", [menuItemId]);

  const rows = semiRows.flatMap((row) =>
    (row.substitutes || []).map((substitute, index) => [
      menuItemId,
      row.semiItemId,
      substitute.semiItemId,
      substitute.extraPrice,
      index + 1,
    ])
  );
  if (!rows.length) return;

  const ids = [...new Set(rows.map((row) => row[2]))];
  const [found] = await connection.query(
    "SELECT id FROM stock_semi_items WHERE id IN (?) AND is_active = TRUE",
    [ids]
  );
  if (found.length !== ids.length) {
    throw createHttpError(400, "Ada pilihan bahan olahan yang tidak ditemukan. Muat ulang daftar bahan olahan.");
  }

  await connection.query(
    `INSERT INTO menu_item_semi_substitutes
       (menu_item_id, semi_item_id, substitute_semi_item_id, extra_price, sort_order)
     VALUES ?`,
    [rows]
  );
};

// The swaps sent for one sold item ([{ fromSemiItemId, toSemiItemId }]),
// checked against the menu's recipe: one per bahan olahan of the menu, to one
// of its substitutes in that menu. Returns them with names and extra price
// for the order.
const resolveOrderIngredientSwaps = async (connection, menuItemId, requested) => {
  const wanted = new Map();
  for (const swap of Array.isArray(requested) ? requested : []) {
    const from = Number(swap?.fromSemiItemId);
    const to = Number(swap?.toSemiItemId);
    if (from > 0 && to > 0 && from !== to) wanted.set(from, to);
  }
  if (!wanted.size) return [];

  const [rows] = await connection.query(
    `SELECT sm.semi_item_id AS from_id, f.name AS from_name,
            s.substitute_semi_item_id AS to_id, t.name AS to_name, s.extra_price
     FROM stock_semi_item_menus sm
     JOIN stock_semi_items f ON f.id = sm.semi_item_id
     JOIN menu_item_semi_substitutes s
       ON s.menu_item_id = sm.menu_item_id AND s.semi_item_id = sm.semi_item_id
     JOIN stock_semi_items t ON t.id = s.substitute_semi_item_id AND t.is_active = TRUE
     WHERE sm.menu_item_id = ?`,
    [Number(menuItemId) || 0]
  );

  return [...wanted].map(([from, to]) => {
    const row = rows.find((candidate) => candidate.from_id === from && candidate.to_id === to);
    if (!row) {
      throw createHttpError(400, "Pilihan bahan tidak tersedia untuk menu ini. Muat ulang menu.");
    }
    return {
      fromSemiItemId: from,
      toSemiItemId: to,
      fromName: row.from_name,
      toName: row.to_name,
      extraPrice: Number(row.extra_price) || 0,
    };
  });
};

// Semi items by id, with what a swapped recipe line takes from them.
const findSemiRowsById = async (db, ids) => {
  const uniqueIds = [...new Set(ids.map(Number).filter((id) => id > 0))];
  if (!uniqueIds.length) return new Map();

  const [rows] = await db.query(
    "SELECT id, name, unit, stock, unit_cost FROM stock_semi_items WHERE id IN (?)",
    [uniqueIds]
  );
  return new Map(rows.map((row) => [row.id, row]));
};

// findRecipeLines rows of one menu with each swapped bahan olahan line taken
// from its substitute (same quantity).
const swapRecipeRows = (rows, swaps = [], semiRowsById = new Map()) => {
  if (!swaps.length) return rows;

  return rows.map((row) => {
    if (row.kind !== "semi") return row;

    const swap = swaps.find((candidate) => Number(candidate.fromSemiItemId) === Number(row.semi_item_id));
    const substitute = swap && semiRowsById.get(Number(swap.toSemiItemId));
    if (!substitute) return row;

    return {
      ...row,
      semi_item_id: substitute.id,
      name: substitute.name,
      unit: substitute.unit,
      stock: substitute.stock,
      unit_cost: substitute.unit_cost,
      line_cost: lineCost(row.quantity, substitute.unit_cost),
    };
  });
};

module.exports = {
  buildIngredientChoices,
  findSemiRowsById,
  findSubstituteRows,
  ingredientSubstitutes,
  normalizeSubstitutes,
  replaceMenuSubstitutes,
  resolveOrderIngredientSwaps,
  swapRecipeRows,
};
