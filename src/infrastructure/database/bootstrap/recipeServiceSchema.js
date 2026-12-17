// menu_item_recipes.applies_to: which orders a bahan baku line of a menu is
// used for. 'semua' (every order, the Komposisi Bahan), 'dine_in' (Khusus Dine
// In: Dine In and Crew orders) or 'take_away' (Take Away: Take Away and
// Online orders), e.g. plastik or box. A bahan may be in each list once, so
// the unique key takes applies_to too. Existing rows stay 'semua'.
const RECIPE_SCOPES = ["semua", "dine_in", "take_away"];

const ensureRecipeServiceSchema = async (db) => {
  const [columns] = await db.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'menu_item_recipes' AND column_name = 'applies_to'`
  );
  if (!columns.length) {
    await db.query(
      "ALTER TABLE menu_item_recipes ADD COLUMN applies_to VARCHAR(10) NOT NULL DEFAULT 'semua' AFTER quantity"
    );
  }

  const [indexes] = await db.query(
    `SELECT DISTINCT index_name AS name FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = 'menu_item_recipes'`
  );
  const names = new Set(indexes.map((row) => row.name));
  if (names.has("uniq_recipes_menu_stock_scope")) return;

  // The new key is added in the same statement as the old one is dropped, so
  // the menu_item_id foreign key keeps an index throughout.
  await db.query(
    `ALTER TABLE menu_item_recipes
       ADD UNIQUE KEY uniq_recipes_menu_stock_scope (menu_item_id, stock_item_id, applies_to)${
         names.has("uniq_recipes_menu_stock") ? ", DROP INDEX uniq_recipes_menu_stock" : ""
       }`
  );
};

module.exports = { RECIPE_SCOPES, ensureRecipeServiceSchema };
