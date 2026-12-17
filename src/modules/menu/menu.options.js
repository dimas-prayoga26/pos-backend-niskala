// Request/seed normalizers for a menu item's recipe and price row.
const { normalizeSubstitutes } = require("./menu.ingredientSwaps");

// Recipe quantities are stored as plain numbers (shown as 8, 0.015); rounding
// to 4 decimals keeps float noise like 0.30000000000000004 out of the table.
const roundRecipeQuantity = (value) =>
  Math.round((Number(value) || 0) * 10000) / 10000;

// An ingredient is a bahan olahan when semiItemId is set, otherwise a
// bahan baku (stockItemId). A bahan olahan may carry its Pilihan
// (substitutes: [{ semiItemId, extraPrice }]).
// appliesTo ("Dipakai saat"): "semua" (every order), "dine_in" (Dine In,
// Crew) or "take_away" (Take Away, Online); bahan olahan are always "semua".
const RECIPE_SCOPES = ["semua", "dine_in", "take_away"];

const normalizeAppliesTo = (value) => {
  const scope = String(value || "").trim().toLowerCase();
  return RECIPE_SCOPES.includes(scope) ? scope : "semua";
};

const normalizeIngredient = (ingredient) => {
  const semiItemId = Number(ingredient?.semiItemId || ingredient?.semi_item_id) || null;

  return {
    stockItemId: semiItemId
      ? null
      : Number(ingredient?.stockItemId || ingredient?.stock_item_id) || null,
    semiItemId,
    quantity: roundRecipeQuantity(ingredient?.quantity),
    appliesTo: semiItemId ? "semua" : normalizeAppliesTo(ingredient?.appliesTo ?? ingredient?.applies_to),
    note: String(ingredient?.note || "").trim(),
    substitutes: semiItemId ? normalizeSubstitutes(semiItemId, ingredient?.substitutes) : [],
  };
};

// Recipe rows must point at a stock item; quantities are in that item's unit.
// The menu_item_recipes table allows one row per item, so repeats are summed.
const normalizeIngredients = (ingredients) => {
  const ingredientsByItemKey = new Map();

  (Array.isArray(ingredients) ? ingredients : [])
    .map(normalizeIngredient)
    .filter(
      (ingredient) =>
        (ingredient.stockItemId > 0 || ingredient.semiItemId > 0) && ingredient.quantity >= 0
    )
    .forEach((ingredient) => {
      const key = ingredient.semiItemId
        ? `semi:${ingredient.semiItemId}`
        : `raw:${ingredient.stockItemId}:${ingredient.appliesTo}`;
      const existing = ingredientsByItemKey.get(key);

      if (existing) {
        existing.quantity = roundRecipeQuantity(existing.quantity + ingredient.quantity);
        existing.substitutes = normalizeSubstitutes(existing.semiItemId, [
          ...existing.substitutes,
          ...ingredient.substitutes,
        ]);
      } else {
        ingredientsByItemKey.set(key, ingredient);
      }
    });

  return [...ingredientsByItemKey.values()];
};

const PRICE_ROW_COLUMNS =
  "(menu_item_id, regular_price, online_price, hpp_cost, gross_profit)";

// The menu_item_prices row of a menu item, or null when it has no price.
const toPriceRow = (
  menuItemId,
  { regularPrice, onlinePrice, hppCost, grossProfit }
) =>
  regularPrice === null || regularPrice === undefined
    ? null
    : [menuItemId, regularPrice, onlinePrice ?? null, hppCost ?? 0, grossProfit ?? 0];

module.exports = {
  PRICE_ROW_COLUMNS,
  normalizeIngredients,
  roundRecipeQuantity,
  toPriceRow,
};
