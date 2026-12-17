const { pool } = require("../../infrastructure/database/pool");
const { findBundleChoices, findBundleItems } = require("./menu.bundles");
const {
  PRICE_ROW_COLUMNS,
  normalizeIngredients,
  toPriceRow,
} = require("./menu.options");
const { findRecipeLines } = require("./menu.recipeLines");
const {
  buildIngredientChoices,
  findSubstituteRows,
  ingredientSubstitutes,
  replaceMenuSubstitutes,
} = require("./menu.ingredientSwaps");
const { bestSellerGroupOf } = require("../categories/bestSeller");
const { printStickerOf } = require("../categories/sticker");

const toNullableNumber = (value) =>
  value === null || value === undefined ? null : Number(value);

// Price fields come from menu_item_prices; all are null without a price row.
const mapMenuItem = (row) => {
  if (!row) return null;

  const regularPrice = toNullableNumber(row.regular_price);
  const hppCost = toNullableNumber(row.hpp_cost);
  const grossProfit = toNullableNumber(row.gross_profit);

  return {
    _id: row.id,
    id: row.id,
    categoryId: row.category_id,
    name: row.name,
    description: row.description ?? null,
    price: regularPrice,
    regularPrice,
    onlinePrice: toNullableNumber(row.online_price),
    // Kategori Promo: the package costs its menus' price less this percent.
    discountPercent: Number(row.discount_percent || 0),
    // Promo loyalty: given by Tukar for a loyalty reward (which one: Program
    // Promo), never sold from the grid.
    isLoyaltyPromo: Boolean(row.is_loyalty_promo),
    includeOnlinePlatform: Boolean(row.include_online_platform),
    hppCost,
    hpp: hppCost,
    grossProfit,
    profit: grossProfit,
    ingredients: [],
    // Kategori Promo: a menu of a promo category is a package of other menus
    // (bundleItems) and choices of a category (bundleChoices) instead of a recipe.
    isBundle: Boolean(row.category_is_bundle),
    bundleItems: [],
    bundleChoices: [],
    imagePath: row.image_path,
    isAvailable: Boolean(row.is_available),
    category: row.category_name
      ? {
          _id: row.category_id,
          id: row.category_id,
          name: row.category_name,
          icon: row.category_icon,
          tax: row.category_tax === null ? null : Number(row.category_tax),
          taxRate: row.category_tax === null ? null : Number(row.category_tax),
          isBundle: Boolean(row.category_is_bundle),
          // Its tab in Best Seller on Home (Makanan, Minuman, Snack or null).
          bestSellerGroup: bestSellerGroupOf({
            group: row.category_best_seller_group,
            name: row.category_name,
            isBundle: row.category_is_bundle,
          }),
          // Its menus get a cup sticker each (Pengaturan → Stiker).
          printSticker: printStickerOf({
            value: row.category_print_sticker,
            name: row.category_name,
            isBundle: row.category_is_bundle,
          }),
          sortOrder: Number(row.category_sort_order || 0),
          position: Number(row.category_sort_order || 0),
        }
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

const baseQuery = `
  SELECT
    mi.*,
    mip.regular_price,
    mip.online_price,
    mip.hpp_cost,
    mip.gross_profit,
    mip.discount_percent,
    c.name AS category_name,
    c.icon AS category_icon,
    c.tax AS category_tax,
    c.is_bundle AS category_is_bundle,
    c.best_seller_group AS category_best_seller_group,
    c.print_sticker AS category_print_sticker,
    c.sort_order AS category_sort_order
  FROM menu_items mi
  JOIN categories c ON c.id = mi.category_id
  LEFT JOIN menu_item_prices mip ON mip.menu_item_id = mi.id
`;

// The POS only offers a package while all its menus are available and each
// of its choices has an available menu.
const sellableFilter = `
  mi.is_available = TRUE AND c.is_active = TRUE
  AND NOT EXISTS (
    SELECT 1
    FROM menu_item_bundle_items bi
    JOIN menu_items bm ON bm.id = bi.menu_item_id
    JOIN categories bc ON bc.id = bm.category_id
    WHERE bi.bundle_menu_item_id = mi.id
      AND (bm.is_available = FALSE OR bc.is_active = FALSE)
  )
  AND NOT EXISTS (
    SELECT 1
    FROM menu_item_bundle_choices bch
    WHERE bch.bundle_menu_item_id = mi.id
      AND NOT EXISTS (
        SELECT 1
        FROM menu_items cm
        JOIN categories cc ON cc.id = cm.category_id
        WHERE cm.is_available = TRUE AND cc.is_active = TRUE
          AND (
            EXISTS (
              SELECT 1 FROM menu_item_bundle_choice_menus o
              WHERE o.bundle_choice_id = bch.id AND o.menu_item_id = cm.id
            )
            OR (
              cm.category_id = bch.category_id
              AND NOT EXISTS (SELECT 1 FROM menu_item_bundle_choice_menus o WHERE o.bundle_choice_id = bch.id)
            )
          )
      )
  )
`;

const categoryOrder = `
  CASE WHEN c.sort_order > 0 THEN c.sort_order ELSE 9999 END
`;

const menuItemOrder = `
  CASE mi.name
    WHEN 'Cappuccino' THEN 1
    WHEN 'Cafe Latte' THEN 2
    WHEN 'Butterscotch Latte' THEN 3
    WHEN 'Caramel Latte' THEN 4
    WHEN 'Vanilla Latte' THEN 5
    WHEN 'Hazelnut Latte' THEN 6
    WHEN 'Aren Latte' THEN 7
    WHEN 'Moccacino' THEN 8
    WHEN 'Berry Coffee Milk' THEN 9
    WHEN 'Americano' THEN 10
    WHEN 'Longblack' THEN 11
    WHEN 'On The Rock Espresso' THEN 12
    WHEN 'Tropical Americano' THEN 13
    WHEN 'Elberry Americano' THEN 14
    WHEN 'Berry Summer' THEN 15
    WHEN 'Chocolate' THEN 16
    WHEN 'Matcha' THEN 17
    WHEN 'Cookies and Cream' THEN 18
    WHEN 'Lychee Tea' THEN 19
    WHEN 'Lemon Tea' THEN 20
    WHEN 'Jeruk Nipis Songkit' THEN 21
    WHEN 'Thai Tea' THEN 22
    WHEN 'Fried Egg Rice Bowl' THEN 23
    WHEN 'Chicken Katsu Rice Bowl' THEN 24
    WHEN 'Chicken Teriyaki Rice Bowl' THEN 25
    WHEN 'Ayam Geprek Rice Bowl' THEN 26
    WHEN 'Beef Teriyaki Rice Bowl' THEN 27
    WHEN 'Indomie Goreng Telur' THEN 28
    WHEN 'Indomie Rebus Telur' THEN 29
    WHEN 'Kentang Goreng' THEN 30
    WHEN 'Mix Platter' THEN 31
    WHEN 'Cireng' THEN 32
    WHEN 'Pisang Nugget Keju Coklat' THEN 33
    WHEN 'Roti Bakar' THEN 34
    ELSE 99
  END
`;

const attachRecipes = async (menuItems) => {
  if (!menuItems.length) return menuItems;

  const ids = menuItems.map((item) => item.id);
  const ingredientRows = await findRecipeLines(pool, ids);
  const substituteRows = await findSubstituteRows(pool, ids);

  const ingredientsByMenuItemId = new Map();

  for (const row of ingredientRows) {
    if (!ingredientsByMenuItemId.has(row.menu_item_id)) {
      ingredientsByMenuItemId.set(row.menu_item_id, []);
    }

    ingredientsByMenuItemId.get(row.menu_item_id).push({
      _id: row.id,
      id: row.id,
      stockItemId: row.stock_item_id,
      semiItemId: row.semi_item_id,
      stockItemName: row.name,
      ingredientName: row.name,
      name: row.name,
      quantity: Number(row.quantity),
      unit: row.unit,
      // Komposisi Bahan ("semua"), Dine In or Take Away.
      appliesTo: row.applies_to || "semua",
      cost: Number(row.line_cost) || 0,
      note: row.note || "",
      // Pilihan of a bahan olahan line in this menu (Komposisi Bahan).
      ...(row.kind === "semi" && { substitutes: ingredientSubstitutes(row, substituteRows) }),
    });
  }

  const bundleRows = await findBundleItems(pool, ids);
  const bundleItemsByMenuItemId = new Map();

  for (const row of bundleRows) {
    const bundleId = row.bundle_menu_item_id;
    if (!bundleItemsByMenuItemId.has(bundleId)) bundleItemsByMenuItemId.set(bundleId, []);

    bundleItemsByMenuItemId.get(bundleId).push({
      _id: row.id,
      id: row.id,
      menuItemId: row.menu_item_id,
      name: row.name,
      quantity: Number(row.quantity),
      price: toNullableNumber(row.regular_price),
      onlinePrice: toNullableNumber(row.online_price),
      hppCost: Number(row.hpp_cost || 0),
      isAvailable: Boolean(row.is_available) && Boolean(row.category_is_active),
    });
  }

  const choiceRows = await findBundleChoices(pool, ids);
  const bundleChoicesByMenuItemId = new Map();

  for (const row of choiceRows) {
    const bundleId = row.bundle_menu_item_id;
    if (!bundleChoicesByMenuItemId.has(bundleId)) bundleChoicesByMenuItemId.set(bundleId, []);

    bundleChoicesByMenuItemId.get(bundleId).push({
      _id: row.id,
      id: row.id,
      categoryId: row.category_id,
      // Its own name (null: named after the category); categoryName shows either.
      label: row.label,
      categoryName: row.category_name,
      quantity: Number(row.quantity),
      // The menus it offers (none: every menu of the category).
      menuItemIds: row.menuItemIds,
    });
  }

  // HPP Take Away: the stored HPP (Dine In) without the Dine In lines,
  // with the Take Away ones.
  const takeAwayHppOf = (item) =>
    (ingredientsByMenuItemId.get(item.id) || []).reduce(
      (hpp, line) =>
        hpp + (line.appliesTo === "take_away" ? line.cost : line.appliesTo === "dine_in" ? -line.cost : 0),
      Number(item.hppCost) || 0
    );

  return menuItems.map((item) => ({
    ...item,
    hppCostTakeAway: item.hppCost == null ? item.hppCost : takeAwayHppOf(item),
    ingredients: ingredientsByMenuItemId.get(item.id) || [],
    // Bahan olahan the cashier may swap (Nasi Putih -> Nasi Daun Jeruk), with
    // the extra price and the menu's HPP with each option.
    ingredientChoices: buildIngredientChoices(
      item.hppCost,
      ingredientRows.filter((row) => row.menu_item_id === item.id),
      substituteRows
    ),
    bundleItems: bundleItemsByMenuItemId.get(item.id) || [],
    bundleChoices: bundleChoicesByMenuItemId.get(item.id) || [],
  }));
};

const setDiscountPercent = (connection, menuItemId, discountPercent) =>
  connection.query("UPDATE menu_item_prices SET discount_percent = ? WHERE menu_item_id = ?", [
    discountPercent,
    menuItemId,
  ]);

// Replaces the price row; recipe rows (with the Pilihan of their bahan
// olahan) only when an ingredients array is supplied.
const replacePriceAndRecipe = async (
  connection,
  menuItemId,
  { price, ingredients }
) => {
  await connection.query("DELETE FROM menu_item_prices WHERE menu_item_id = ?", [
    menuItemId,
  ]);

  const priceRow = toPriceRow(menuItemId, price);
  if (priceRow) {
    await connection.query(
      `INSERT INTO menu_item_prices ${PRICE_ROW_COLUMNS} VALUES (?)`,
      [priceRow]
    );
  }

  if (!Array.isArray(ingredients)) return;

  const normalizedIngredients = normalizeIngredients(ingredients);
  await connection.query("DELETE FROM menu_item_recipes WHERE menu_item_id = ?", [
    menuItemId,
  ]);
  await connection.query("DELETE FROM stock_semi_item_menus WHERE menu_item_id = ?", [
    menuItemId,
  ]);

  // One sort_order sequence over both tables keeps the form's line order.
  const rows = normalizedIngredients.map((ingredient, index) => ({
    ...ingredient,
    sortOrder: index + 1,
  }));
  const rawRows = rows.filter((row) => row.stockItemId);
  const semiRows = rows.filter((row) => row.semiItemId);

  if (rawRows.length) {
    await connection.query(
      `INSERT INTO menu_item_recipes
        (menu_item_id, stock_item_id, quantity, applies_to, sort_order, note)
       VALUES ?`,
      [
        rawRows.map((ingredient) => [
          menuItemId,
          ingredient.stockItemId,
          ingredient.quantity,
          ingredient.appliesTo || "semua",
          ingredient.sortOrder,
          ingredient.note || null,
        ]),
      ]
    );
  }
  if (semiRows.length) {
    await connection.query(
      `INSERT INTO stock_semi_item_menus
        (menu_item_id, semi_item_id, quantity, sort_order, note)
       VALUES ?`,
      [
        semiRows.map((ingredient) => [
          menuItemId,
          ingredient.semiItemId,
          ingredient.quantity,
          ingredient.sortOrder,
          ingredient.note || null,
        ]),
      ]
    );
  }
  await replaceMenuSubstitutes(connection, menuItemId, semiRows);
};

const findAll = async ({ includeUnavailable = false } = {}) => {
  const [rows] = await pool.query(
    `${baseQuery}
     ${includeUnavailable ? "" : `WHERE ${sellableFilter}`}
     ORDER BY ${categoryOrder}, ${menuItemOrder}, mi.name ASC`
  );
  return attachRecipes(rows.map(mapMenuItem));
};

const findByCategoryId = async (
  categoryId,
  { includeUnavailable = false } = {}
) => {
  const [rows] = await pool.query(
    `${baseQuery}
     WHERE mi.category_id = ?
       ${includeUnavailable ? "" : `AND ${sellableFilter}`}
     ORDER BY ${menuItemOrder}, mi.name ASC`,
    [categoryId]
  );
  return attachRecipes(rows.map(mapMenuItem));
};

const findById = async (id) => {
  const [rows] = await pool.query(`${baseQuery} WHERE mi.id = ? LIMIT 1`, [id]);
  const [menuItem] = await attachRecipes(rows.map(mapMenuItem).filter(Boolean));
  return menuItem || null;
};

const countImagePathReferences = async (imagePath) => {
  if (!imagePath) return 0;

  const [rows] = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM menu_items WHERE image_path = ?) AS total`,
    [imagePath]
  );

  return Number(rows[0]?.total) || 0;
};

const insertMenuItem = async (
  connection,
  { categoryId, name, description = null, shouldIncludeOnlinePlatform, imagePath, isAvailable, isLoyaltyPromo = false }
) => {
  const [result] = await connection.query(
    `INSERT INTO menu_items
      (category_id, name, description, include_online_platform, image_path, is_available, is_loyalty_promo)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      categoryId,
      name,
      description,
      shouldIncludeOnlinePlatform ? 1 : 0,
      imagePath || null,
      isAvailable ? 1 : 0,
      isLoyaltyPromo ? 1 : 0,
    ]
  );

  return result.insertId;
};

const updateMenuItem = async (
  connection,
  id,
  { categoryId, name, description = null, shouldIncludeOnlinePlatform, imagePath, isAvailable, isLoyaltyPromo = false }
) => {
  await connection.query(
    `UPDATE menu_items
     SET category_id = ?,
         name = ?,
         description = ?,
         include_online_platform = ?,
         image_path = ?,
         is_available = ?,
         is_loyalty_promo = ?
     WHERE id = ?`,
    [
      categoryId,
      name,
      description,
      shouldIncludeOnlinePlatform ? 1 : 0,
      imagePath || null,
      isAvailable ? 1 : 0,
      isLoyaltyPromo ? 1 : 0,
      id,
    ]
  );
};

const remove = async (id) => {
  const [result] = await pool.query("DELETE FROM menu_items WHERE id = ?", [
    id,
  ]);
  return result.affectedRows > 0;
};

// The switch on a promo card: only whether it is sold, nothing else.
const setAvailable = async (id, isAvailable) => {
  const [result] = await pool.query("UPDATE menu_items SET is_available = ? WHERE id = ?", [
    isAvailable ? 1 : 0,
    id,
  ]);
  return result.affectedRows > 0;
};

// Riwayat of a promo card: the order lines of this menu, newest first, with
// their order, and totals over all of them.
const findSales = async (id, { page, perPage }) => {
  const [[summary]] = await pool.query(
    `SELECT COUNT(*) AS line_count, COUNT(DISTINCT order_id) AS order_count,
            COALESCE(SUM(quantity), 0) AS quantity, COALESCE(SUM(price), 0) AS revenue
     FROM order_items WHERE menu_item_id = ?`,
    [id]
  );
  const [rows] = await pool.query(
    `SELECT oi.id, oi.order_id, oi.quantity, oi.price, oi.variant,
            o.order_code, o.order_date, o.customer_name, o.customer_phone, o.order_type, o.order_status
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     WHERE oi.menu_item_id = ?
     ORDER BY o.order_date DESC, oi.id DESC
     LIMIT ? OFFSET ?`,
    [id, perPage, (page - 1) * perPage]
  );

  return {
    summary: {
      lines: Number(summary.line_count),
      orders: Number(summary.order_count),
      quantity: Number(summary.quantity),
      revenue: Number(summary.revenue),
    },
    rows: rows.map((row) => ({
      id: row.id,
      orderId: row.order_id,
      orderCode: row.order_code,
      orderDate: row.order_date,
      customerName: row.customer_name || "",
      customerPhone: row.customer_phone || "",
      orderType: row.order_type || "",
      orderStatus: row.order_status || "",
      variant: row.variant || "",
      quantity: Number(row.quantity),
      price: Number(row.price),
    })),
  };
};

module.exports = {
  countImagePathReferences,
  findAll,
  findByCategoryId,
  findById,
  insertMenuItem,
  remove,
  findSales,
  replacePriceAndRecipe,
  setAvailable,
  setDiscountPercent,
  updateMenuItem,
};
