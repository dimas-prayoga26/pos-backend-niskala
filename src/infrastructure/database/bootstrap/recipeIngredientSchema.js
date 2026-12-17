// stock_raw_items.is_recipe_ingredient ("Bahan Resep / Bukan Resep") is gone
// since 2026-12-16: every bahan baku can be used in a recipe. Drops the column
// from older databases.
const dropRecipeIngredientFlag = async (db) => {
  const [columns] = await db.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'stock_raw_items' AND column_name = 'is_recipe_ingredient'`
  );
  if (!columns.length) return;
  await db.query("ALTER TABLE stock_raw_items DROP COLUMN is_recipe_ingredient");
};

module.exports = { dropRecipeIngredientFlag };
