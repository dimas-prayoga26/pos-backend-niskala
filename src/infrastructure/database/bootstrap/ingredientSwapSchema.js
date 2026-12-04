// Bahan olahan that can stand in for another in a menu (Nasi Putih -> Nasi
// Daun Jeruk, see modules/menu/menu.ingredientSwaps), and the swaps picked
// for each sold item:
//   menu_item_semi_substitutes     in this menu, its bahan olahan semi_item_id
//                                  may be swapped for substitute_semi_item_id,
//                                  extra_price more per item (set in the menu
//                                  form's Komposisi Bahan)
//   stock_semi_item_substitutes    the old rule per bahan olahan for every
//                                  menu; copied once into the menus, no longer
//                                  read (kept so the old code still works)
//   order_item_ingredient_swaps    the swaps of a sold item, with the names
//                                  and extra price at the sale
// Runs after stock_semi_items, menu_items and order_items exist.
const MENU_SUBSTITUTES_SEED = "menu_semi_substitutes_from_semi_rules";

const ensureIngredientSwapSchema = async (db) => {
  await db.query(`CREATE TABLE IF NOT EXISTS stock_semi_item_substitutes (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    semi_item_id INT UNSIGNED NOT NULL,
    substitute_semi_item_id INT UNSIGNED NOT NULL,
    extra_price INT NOT NULL DEFAULT 0,
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_stock_semi_item_substitutes (semi_item_id, substitute_semi_item_id),
    INDEX idx_stock_semi_item_substitutes_substitute (substitute_semi_item_id),
    CONSTRAINT fk_stock_semi_item_substitutes_semi
      FOREIGN KEY (semi_item_id) REFERENCES stock_semi_items(id) ON DELETE CASCADE,
    CONSTRAINT fk_stock_semi_item_substitutes_substitute
      FOREIGN KEY (substitute_semi_item_id) REFERENCES stock_semi_items(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);

  await db.query(`CREATE TABLE IF NOT EXISTS order_item_ingredient_swaps (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    order_item_id INT UNSIGNED NOT NULL,
    from_semi_item_id INT UNSIGNED NULL,
    to_semi_item_id INT UNSIGNED NULL,
    from_name VARCHAR(150) NOT NULL,
    to_name VARCHAR(150) NOT NULL,
    extra_price INT NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_order_item_ingredient_swaps_order_item_id (order_item_id),
    CONSTRAINT fk_order_item_ingredient_swaps_order_item
      FOREIGN KEY (order_item_id) REFERENCES order_items(id) ON DELETE CASCADE,
    CONSTRAINT fk_order_item_ingredient_swaps_from
      FOREIGN KEY (from_semi_item_id) REFERENCES stock_semi_items(id) ON DELETE SET NULL,
    CONSTRAINT fk_order_item_ingredient_swaps_to
      FOREIGN KEY (to_semi_item_id) REFERENCES stock_semi_items(id) ON DELETE SET NULL
  ) ENGINE=InnoDB`);

  await db.query(`CREATE TABLE IF NOT EXISTS menu_item_semi_substitutes (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    menu_item_id INT UNSIGNED NOT NULL,
    semi_item_id INT UNSIGNED NOT NULL,
    substitute_semi_item_id INT UNSIGNED NOT NULL,
    extra_price INT NOT NULL DEFAULT 0,
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_menu_item_semi_substitutes (menu_item_id, semi_item_id, substitute_semi_item_id),
    INDEX idx_menu_item_semi_substitutes_semi (semi_item_id),
    INDEX idx_menu_item_semi_substitutes_substitute (substitute_semi_item_id),
    CONSTRAINT fk_menu_item_semi_substitutes_menu
      FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE CASCADE,
    CONSTRAINT fk_menu_item_semi_substitutes_semi
      FOREIGN KEY (semi_item_id) REFERENCES stock_semi_items(id) ON DELETE CASCADE,
    CONSTRAINT fk_menu_item_semi_substitutes_substitute
      FOREIGN KEY (substitute_semi_item_id) REFERENCES stock_semi_items(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);

  // Once per database (seed_runs), so a pengganti the admin removes from a
  // menu later does not come back: every menu using a bahan olahan gets the
  // old rule's substitutes, so the cashier sees no change.
  await db.query(`CREATE TABLE IF NOT EXISTS seed_runs (
    name VARCHAR(100) PRIMARY KEY,
    ran_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);
  const [done] = await db.query("SELECT name FROM seed_runs WHERE name = ?", [MENU_SUBSTITUTES_SEED]);
  if (done.length) return;

  await db.query(
    `INSERT IGNORE INTO menu_item_semi_substitutes
       (menu_item_id, semi_item_id, substitute_semi_item_id, extra_price, sort_order)
     SELECT DISTINCT sm.menu_item_id, s.semi_item_id, s.substitute_semi_item_id, s.extra_price, s.sort_order
     FROM stock_semi_item_menus sm
     JOIN stock_semi_item_substitutes s ON s.semi_item_id = sm.semi_item_id`
  );
  await db.query("INSERT IGNORE INTO seed_runs (name) VALUES (?)", [MENU_SUBSTITUTES_SEED]);
};

module.exports = { ensureIngredientSwapSchema };
