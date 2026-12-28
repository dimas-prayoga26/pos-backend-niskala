// Startup schema management: runs on every boot before the server listens.
// Every statement must stay idempotent; see docs/architecture.md.
const config = require("../../../config/env");
const logger = require("../../../shared/logger");
const { pool, serverPool } = require("../pool");
const { getColumnNames, runSafeMigration, tableExists } = require("./helpers");
const {
  removeMenuSizes,
  removeRecipeUnits,
  seedDefaultMenuCatalog,
  useDoubleRecipeQuantities,
} = require("./menuCatalog");
const { backfillMonthlyOrderCodes } = require("./orderCodes");
const {
  backfillOrderPlatformRelations,
  createMetaDataPlatformTable,
  createOrderPlatformRelationTable,
  migrateLegacyOrderPlatformMaster,
  seedMetaDataPlatforms,
} = require("./platforms");
const {
  seedCategories,
  seedRecapFormats,
  seedStockItems,
} = require("./seedData");
const { refreshMenuCosts } = require("../../../modules/menu/menu.costs");
const { ensureNotaSchema } = require("./notaSchema");
const { ensurePaymentActualsSchema } = require("./paymentActualsSchema");
const { ensurePaymentSourcesSchema } = require("./paymentSourcesSchema");
const { ensureSemiItemsSchema } = require("./semiItemsSchema");
const { dropRecipeIngredientFlag } = require("./recipeIngredientSchema");
const { ensureRecipeServiceSchema } = require("./recipeServiceSchema");
const { ensureHppPendingSchema } = require("./hppPendingSchema");
const { ensureDayClosingSchema } = require("./dayClosingSchema");
const { ensureShoppingSchema } = require("./shoppingSchema");
const { ensureSupplySchema } = require("./supplySchema");
const { ensureWasteSchema } = require("./wasteSchema");
const { ensureOpnameSchema } = require("./opnameSchema");
const { ensureMerkSchema } = require("./merkSchema");
const { seedCogsSheet } = require("./cogsSeed");
const { seedCogsCategories, seedSheetCategoryTabs } = require("./cogsCategorySeed");
const { seedCogsMenuFill } = require("./cogsMenuFillSeed");
const { ensureBundleSchema } = require("./bundleSchema");
const { ensureIngredientSwapSchema } = require("./ingredientSwapSchema");
const { ensureApiIntegrationsSchema } = require("./apiIntegrationsSchema");
const { ensureLoyaltySyncSchema } = require("./loyaltySyncSchema");
const { ensureOrderTotalsSchema } = require("./orderTotalsSchema");
const { ensurePaymentMutationLinksSchema } = require("./paymentMutationLinksSchema");

const connectDB = async () => {
  await serverPool.query(
    `CREATE DATABASE IF NOT EXISTS \`${config.dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      phone VARCHAR(30) NOT NULL,
      email VARCHAR(150) NOT NULL UNIQUE,
      password VARCHAR(255) NOT NULL,
      role VARCHAR(50) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  await runSafeMigration("UPDATE users SET role = 'Cashier' WHERE LOWER(role) = 'waiter'");
  await runSafeMigration("UPDATE users SET name = 'Cashier' WHERE LOWER(name) = 'waiter'");

  // Default categories go only into a brand-new table; a deleted one stays deleted.
  const isNewCategoryTable = !(await tableExists("categories"));
  await pool.query(`
    CREATE TABLE IF NOT EXISTS categories (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(100) NOT NULL UNIQUE,
      icon VARCHAR(20),
      tax DECIMAL(5,2) NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_categories_sort_order (sort_order, name)
    )
  `);
  await runSafeMigration("ALTER TABLE categories DROP COLUMN bg_color");
  await runSafeMigration("ALTER TABLE categories ADD COLUMN tax DECIMAL(5,2) NULL AFTER icon");
  await runSafeMigration("ALTER TABLE categories ADD COLUMN sort_order INT NOT NULL DEFAULT 0 AFTER is_active");
  await runSafeMigration("CREATE INDEX idx_categories_sort_order ON categories (sort_order, name)");
  await runSafeMigration(`
    UPDATE categories
    SET sort_order = CASE name
      WHEN 'Coffee' THEN 10
      WHEN 'Non-Coffee' THEN 20
      WHEN 'Main Course' THEN 30
      WHEN 'Snack' THEN 40
      WHEN 'Add Ons' THEN 50
      WHEN 'Catering' THEN 60
      ELSE 1000 + id
    END
    WHERE sort_order = 0
  `);

  // The default menu catalog is seeded only into a brand-new menu_items table.
  const isNewMenuCatalog = !(await tableExists("menu_items"));
  await pool.query(`
    CREATE TABLE IF NOT EXISTS menu_items (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      category_id INT UNSIGNED NOT NULL,
      name VARCHAR(150) NOT NULL,
      description TEXT NULL,
      include_online_platform BOOLEAN NOT NULL DEFAULT FALSE,
      image_path VARCHAR(255),
      is_available BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_menu_items_category_id (category_id),
      CONSTRAINT fk_menu_items_category
        FOREIGN KEY (category_id) REFERENCES categories(id)
        ON DELETE CASCADE
    )
  `);
  await runSafeMigration("ALTER TABLE menu_items CHANGE COLUMN image_url image_path VARCHAR(255) NULL");
  await runSafeMigration("UPDATE menu_items SET image_path = NULL WHERE image_path IS NOT NULL AND image_path NOT LIKE '/uploads/%'");
  // Databases from before menu_item_prices still carry price columns on
  // menu_items; bring them to their last shape so removeMenuSizes can move them.
  const menuItemColumns = await getColumnNames("menu_items");
  if (menuItemColumns.has("price") || menuItemColumns.has("regular_price")) {
    await runSafeMigration("ALTER TABLE menu_items CHANGE COLUMN price regular_price DECIMAL(12,2) NULL");
    await runSafeMigration("ALTER TABLE menu_items ADD COLUMN online_price DECIMAL(12,2) NULL AFTER regular_price");
    await runSafeMigration("ALTER TABLE menu_items ADD COLUMN include_online_platform BOOLEAN NOT NULL DEFAULT FALSE AFTER online_price");
    await runSafeMigration("UPDATE menu_items SET include_online_platform = TRUE WHERE online_price IS NOT NULL");
    await runSafeMigration("ALTER TABLE menu_items ADD COLUMN hpp_cost DECIMAL(12,2) NULL AFTER include_online_platform");
    await runSafeMigration("ALTER TABLE menu_items ADD COLUMN gross_profit DECIMAL(12,2) NULL AFTER hpp_cost");
    await runSafeMigration("ALTER TABLE menu_items DROP COLUMN gross_profit_margin");
  }

  // Only the every-boot seed needed this list of edited/deleted seed menus.
  await runSafeMigration("DROP TABLE IF EXISTS menu_seed_exclusions");

  // Price, online price, HPP and gross profit of a menu item (one row per menu).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS menu_item_prices (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      menu_item_id INT UNSIGNED NOT NULL,
      regular_price DECIMAL(12,2) NOT NULL,
      online_price DECIMAL(12,2) NULL,
      hpp_cost DECIMAL(12,2) NOT NULL DEFAULT 0,
      gross_profit DECIMAL(12,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_menu_item_prices_menu_item (menu_item_id),
      CONSTRAINT fk_menu_item_prices_menu_item
        FOREIGN KEY (menu_item_id) REFERENCES menu_items(id)
        ON DELETE CASCADE
    )
  `);

  // Menus no longer have temperature variants or sizes (sizes are folded away
  // by removeMenuSizes once menu_item_recipes exists).
  await runSafeMigration("DROP TABLE IF EXISTS menu_item_variants");
  await runSafeMigration("ALTER TABLE menu_items DROP COLUMN large_price");
  await runSafeMigration("ALTER TABLE menu_items DROP COLUMN variants_json");
  await runSafeMigration("ALTER TABLE menu_items DROP COLUMN sizes_json");

  await createMetaDataPlatformTable();
  await migrateLegacyOrderPlatformMaster();
  await seedMetaDataPlatforms();

  // Bahan baku. Was stock_items until bahan olahan moved to
  // stock_semi_items (2026-10-28); renaming keeps every row and foreign key.
  // Default bahan go only into a brand-new table, so a hidden or edited one
  // keeps what the admin set.
  const isNewStockTable = !(await tableExists("stock_raw_items")) && !(await tableExists("stock_items"));
  if ((await tableExists("stock_items")) && !(await tableExists("stock_raw_items"))) {
    await pool.query("RENAME TABLE stock_items TO stock_raw_items");
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_raw_items (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(150) NOT NULL UNIQUE,
      category VARCHAR(100) NOT NULL,
      unit VARCHAR(30) NOT NULL,
      stock DECIMAL(12,2) NOT NULL DEFAULT 0,
      minimum_stock DECIMAL(12,2) NOT NULL DEFAULT 0,
      unit_cost INT NOT NULL DEFAULT 0,
      stock_value DECIMAL(14,2) NOT NULL DEFAULT 0,
      supplier VARCHAR(150),
      is_unlimited BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_stock_raw_items_category (category),
      INDEX idx_stock_raw_items_is_active (is_active)
    )
  `);
  await runSafeMigration("ALTER TABLE stock_raw_items ADD COLUMN is_unlimited BOOLEAN NOT NULL DEFAULT FALSE AFTER supplier");
  // unit_cost was called average_cost; renaming before the ADD COLUMN below
  // keeps that from creating an empty second column.
  await runSafeMigration("ALTER TABLE stock_raw_items RENAME COLUMN average_cost TO unit_cost");
  await runSafeMigration("ALTER TABLE stock_raw_items ADD COLUMN unit_cost INT NOT NULL DEFAULT 0 AFTER minimum_stock");
  await runSafeMigration("ALTER TABLE stock_raw_items ADD COLUMN stock_value DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER unit_cost");
  await runSafeMigration("ALTER TABLE stock_raw_items RENAME INDEX idx_stock_items_category TO idx_stock_raw_items_category");
  await runSafeMigration("ALTER TABLE stock_raw_items RENAME INDEX idx_stock_items_is_active TO idx_stock_raw_items_is_active");

  if (isNewStockTable || isNewMenuCatalog) {
    await pool.query(
      `INSERT IGNORE INTO stock_raw_items
        (name, category, unit, stock, minimum_stock, supplier, is_unlimited)
       VALUES ?`,
      [seedStockItems]
    );
  }

  // Bahan olahan (e.g. Nasi cooked from Beras), counted in portions.
  // Their composition and cooking live in stock_semi_item_* (semiItemsSchema).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_semi_items (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(150) NOT NULL UNIQUE,
      category VARCHAR(100) NOT NULL,
      unit VARCHAR(30) NOT NULL,
      stock DECIMAL(12,2) NOT NULL DEFAULT 0,
      minimum_stock DECIMAL(12,2) NOT NULL DEFAULT 0,
      unit_cost INT NOT NULL DEFAULT 0,
      stock_value DECIMAL(14,2) NOT NULL DEFAULT 0,
      portion_size DOUBLE NOT NULL DEFAULT 0,
      yield_quantity DOUBLE NOT NULL DEFAULT 0,
      reset_daily BOOLEAN NOT NULL DEFAULT TRUE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_stock_semi_items_is_active (is_active)
    )
  `);

  // menu_item_recipes was called recipes (renamed 2026-10-29). RENAME TABLE
  // keeps the rows, indexes and foreign keys, whose names stay fk_recipes_* /
  // uniq_recipes_* / idx_recipes_*; the CREATE below uses the same names.
  if ((await tableExists("recipes")) && !(await tableExists("menu_item_recipes"))) {
    await pool.query("RENAME TABLE recipes TO menu_item_recipes");
  }

  // Recipes: pivot menu_items <-> stock_raw_items, one row per ingredient. Quantities
  // are in the stock item's unit. Bahan olahan lines of a menu live in
  // stock_semi_item_menus (semiItemsSchema).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS menu_item_recipes (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      menu_item_id INT UNSIGNED NOT NULL,
      stock_item_id INT UNSIGNED NOT NULL,
      quantity DOUBLE NOT NULL DEFAULT 0,
      cost INT NOT NULL DEFAULT 0,
      sort_order INT NOT NULL DEFAULT 0,
      note VARCHAR(255) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_recipes_menu_stock (menu_item_id, stock_item_id),
      INDEX idx_recipes_stock_item_id (stock_item_id),
      CONSTRAINT fk_recipes_menu_item
        FOREIGN KEY (menu_item_id) REFERENCES menu_items(id)
        ON DELETE CASCADE,
      CONSTRAINT fk_recipes_stock_item
        FOREIGN KEY (stock_item_id) REFERENCES stock_raw_items(id)
        ON DELETE RESTRICT
    )
  `);
  await removeMenuSizes();
  await removeRecipeUnits();
  await useDoubleRecipeQuantities();
  // Cost of each recipe line in whole rupiah (quantity x average cost), kept up
  // to date by refreshMenuCosts.
  await runSafeMigration("ALTER TABLE menu_item_recipes ADD COLUMN cost INT NOT NULL DEFAULT 0 AFTER quantity");
  // Recipes with menu and stock names for reading in phpMyAdmin; the app reads
  // the tables. Optional, so a host without the CREATE VIEW privilege still boots.
  await runSafeMigration(`
    CREATE OR REPLACE SQL SECURITY INVOKER VIEW recipe_details AS
    SELECT
      r.id,
      mi.name AS menu_name,
      si.name AS stock_item_name,
      r.quantity,
      si.unit,
      si.unit_cost,
      r.cost,
      r.note,
      r.menu_item_id,
      r.stock_item_id,
      r.sort_order
    FROM menu_item_recipes r
    JOIN menu_items mi ON mi.id = r.menu_item_id
    JOIN stock_raw_items si ON si.id = r.stock_item_id
    ORDER BY mi.name, r.sort_order, r.id
  `);
  // Menu costing is stored in menu_item_prices now; the 30% overhead view is gone.
  await runSafeMigration("DROP VIEW IF EXISTS menu_costs");

  if (isNewCategoryTable || isNewMenuCatalog) {
    await pool.query("INSERT IGNORE INTO categories (name, icon) VALUES ?", [seedCategories]);
  }
  await runSafeMigration(`
    UPDATE categories
    SET sort_order = CASE name
      WHEN 'Coffee' THEN 10
      WHEN 'Non-Coffee' THEN 20
      WHEN 'Main Course' THEN 30
      WHEN 'Snack' THEN 40
      WHEN 'Add Ons' THEN 50
      WHEN 'Catering' THEN 60
      ELSE 1000 + id
    END
    WHERE sort_order = 0
  `);

  if (isNewMenuCatalog) {
    await seedDefaultMenuCatalog();
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      order_code VARCHAR(40) UNIQUE,
      customer_name VARCHAR(100) NOT NULL,
      customer_phone VARCHAR(50) NULL,
      order_type VARCHAR(50) NOT NULL DEFAULT 'Offline',
      order_status VARCHAR(50) NOT NULL,
      hpp_status VARCHAR(10) NOT NULL DEFAULT 'closed',
      hpp_closed_at DATETIME NULL,
      order_date DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      subtotal DECIMAL(12,2) NOT NULL DEFAULT 0,
      qris_fee DECIMAL(12,2) NOT NULL DEFAULT 0,
      net_total DECIMAL(12,2) NOT NULL DEFAULT 0,
      payment_method VARCHAR(50),
      note TEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await runSafeMigration("ALTER TABLE orders ADD COLUMN note TEXT NULL AFTER payment_method");
  await runSafeMigration("ALTER TABLE orders ADD COLUMN order_code VARCHAR(40) UNIQUE AFTER id");
  await runSafeMigration("ALTER TABLE orders ADD COLUMN customer_phone VARCHAR(50) NULL AFTER customer_name");
  await runSafeMigration("ALTER TABLE orders ADD COLUMN order_type VARCHAR(50) NOT NULL DEFAULT 'Offline' AFTER customer_phone");
  // Stiker cup: Dine In / Take Away of an Offline order (NULL: Online, Crew,
  // or saved before it was asked), and when its stickers were first printed.
  await runSafeMigration("ALTER TABLE orders ADD COLUMN service_type VARCHAR(20) NULL AFTER order_type");
  await runSafeMigration("ALTER TABLE orders ADD COLUMN stickers_printed_at DATETIME NULL AFTER payment_method");
  // guests was never entered in the UI (always 1).
  await runSafeMigration("ALTER TABLE orders DROP COLUMN guests");
  await runSafeMigration("UPDATE orders SET order_type = 'Offline' WHERE order_type = 'Dine In'");
  await runSafeMigration("UPDATE orders SET order_type = 'Online' WHERE order_type = 'Online Order'");
  await backfillMonthlyOrderCodes();
  await pool.query("UPDATE orders SET order_status = 'Completed' WHERE order_status = 'Ready'");
  await runSafeMigration("ALTER TABLE orders DROP FOREIGN KEY fk_orders_table");
  await runSafeMigration("DROP INDEX idx_orders_table_id ON orders");
  await runSafeMigration("ALTER TABLE orders DROP COLUMN table_id");

  await createOrderPlatformRelationTable();
  await backfillOrderPlatformRelations();
  // The platform name now lives only in order_platforms (filled by the backfill above).
  await runSafeMigration("ALTER TABLE orders DROP COLUMN order_platform");
  // subtotal / qris_fee / net_total, and the QRIS fee of old notas.
  await ensureOrderTotalsSchema(pool);

  await runSafeMigration("DROP TABLE IF EXISTS order_online_transactions");
  await runSafeMigration("ALTER TABLE orders DROP COLUMN midtrans_order_id");
  await runSafeMigration("ALTER TABLE orders DROP COLUMN midtrans_transaction_id");
  await runSafeMigration("ALTER TABLE orders DROP COLUMN midtrans_payment_type");
  await runSafeMigration("ALTER TABLE orders DROP COLUMN midtrans_transaction_status");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_catering_details (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      order_id INT UNSIGNED NOT NULL UNIQUE,
      institution VARCHAR(150),
      whatsapp VARCHAR(50),
      order_date DATE,
      event_date DATE,
      delivery_time TIME,
      payment_plan VARCHAR(20) NOT NULL DEFAULT 'Full',
      dp_received DECIMAL(12,2) NOT NULL DEFAULT 0,
      is_paid BOOLEAN NOT NULL DEFAULT FALSE,
      note TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_order_catering_details_order
        FOREIGN KEY (order_id) REFERENCES orders(id)
        ON DELETE CASCADE
    )
  `);
  await runSafeMigration("ALTER TABLE order_catering_details ADD COLUMN payment_plan VARCHAR(20) NOT NULL DEFAULT 'Full' AFTER delivery_time");
  await runSafeMigration("ALTER TABLE order_catering_details ADD COLUMN is_paid BOOLEAN NOT NULL DEFAULT FALSE AFTER dp_received");
  await runSafeMigration("UPDATE order_catering_details SET is_paid = TRUE WHERE payment_plan = 'Full'");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_items (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      order_id INT UNSIGNED NOT NULL,
      item_key VARCHAR(100),
      menu_item_id INT UNSIGNED NULL,
      name VARCHAR(150) NOT NULL,
      variant VARCHAR(50) NULL,
      quantity INT NOT NULL,
      price_per_quantity DECIMAL(12,2) NOT NULL,
      hpp_cost DECIMAL(12,2) NOT NULL DEFAULT 0,
      discount_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
      discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      price DECIMAL(12,2) NOT NULL,
      note VARCHAR(255) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_order_items_order_id (order_id),
      INDEX idx_order_items_menu_item_id (menu_item_id),
      CONSTRAINT fk_order_items_order
        FOREIGN KEY (order_id) REFERENCES orders(id)
        ON DELETE CASCADE,
      CONSTRAINT fk_order_items_menu_item
        FOREIGN KEY (menu_item_id) REFERENCES menu_items(id)
        ON DELETE SET NULL
    )
  `);
  await runSafeMigration("ALTER TABLE order_items ADD COLUMN menu_item_id INT UNSIGNED NULL AFTER item_key");
  await runSafeMigration("ALTER TABLE order_items ADD COLUMN variant VARCHAR(50) NULL AFTER name");
  await runSafeMigration("ALTER TABLE order_items ADD COLUMN hpp_cost DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER price_per_quantity");
  // Line discount (e.g. a free item for a Google Maps review).
  await runSafeMigration("ALTER TABLE order_items ADD COLUMN discount_percent DECIMAL(5,2) NOT NULL DEFAULT 0 AFTER hpp_cost");
  await runSafeMigration("ALTER TABLE order_items ADD COLUMN discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER discount_percent");
  // Catatan per menu ordered (less sugar, tanpa es); orders.note is the old
  // note for the whole nota, kept for the orders made before.
  await runSafeMigration("ALTER TABLE order_items ADD COLUMN note VARCHAR(255) NULL AFTER price");
  await runSafeMigration("CREATE INDEX idx_order_items_menu_item_id ON order_items (menu_item_id)");
  await runSafeMigration(`
    UPDATE order_items oi
    JOIN menu_items mi
      ON mi.id = CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(oi.item_key, '-', 2), '-', -1) AS UNSIGNED)
    SET oi.menu_item_id = mi.id
    WHERE oi.menu_item_id IS NULL
      AND oi.item_key REGEXP '^[0-9]+-[0-9]+'
  `);
  await runSafeMigration(`
    UPDATE order_items oi
    SET oi.hpp_cost = COALESCE(
      (
        SELECT mip.hpp_cost
        FROM menu_item_prices mip
        WHERE mip.menu_item_id = oi.menu_item_id
      ),
      0
    )
    WHERE oi.hpp_cost = 0
  `);
  await runSafeMigration(`
    ALTER TABLE order_items
    ADD CONSTRAINT fk_order_items_menu_item
      FOREIGN KEY (menu_item_id) REFERENCES menu_items(id)
      ON DELETE SET NULL
  `);
  await runSafeMigration("DROP TABLE IF EXISTS order_item_stock_usages");
  // Menu sizes are gone; the variant label still describes historical items.
  await runSafeMigration("ALTER TABLE order_items DROP COLUMN size_name");
  // Per-ingredient HPP of each order item, frozen at sale time: cost =
  // quantity x unit_cost per portion, and the costs sum to order_items.hpp_cost. Later recipe or price changes
  // never touch it; names and units are copied so history stays readable.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_item_costs (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      order_item_id INT UNSIGNED NOT NULL,
      stock_item_id INT UNSIGNED NULL,
      semi_item_id INT UNSIGNED NULL,
      stock_item_name VARCHAR(150) NOT NULL,
      quantity DOUBLE NOT NULL DEFAULT 0,
      unit VARCHAR(30) NOT NULL DEFAULT '',
      unit_cost INT NOT NULL DEFAULT 0,
      cost INT NOT NULL DEFAULT 0,
      hpp_type VARCHAR(10) NOT NULL DEFAULT 'standar',
      hpp_source VARCHAR(10) NOT NULL DEFAULT 'penjualan',
      is_pending BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_order_item_costs_order_item_id (order_item_id),
      INDEX idx_order_item_costs_stock_item_id (stock_item_id),
      INDEX idx_order_item_costs_semi_item_id (semi_item_id),
      CONSTRAINT fk_order_item_costs_order_item
        FOREIGN KEY (order_item_id) REFERENCES order_items(id)
        ON DELETE CASCADE,
      CONSTRAINT fk_order_item_costs_stock_item
        FOREIGN KEY (stock_item_id) REFERENCES stock_raw_items(id)
        ON DELETE SET NULL,
      CONSTRAINT fk_order_item_costs_semi_item
        FOREIGN KEY (semi_item_id) REFERENCES stock_semi_items(id)
        ON DELETE SET NULL
    )
  `);
  // unit_cost was first called unit_cost.
  await runSafeMigration("ALTER TABLE order_item_costs RENAME COLUMN average_cost TO unit_cost");
  if (!(await getColumnNames("order_item_costs")).has("semi_item_id")) {
    await pool.query(`
      ALTER TABLE order_item_costs
        ADD COLUMN semi_item_id INT UNSIGNED NULL AFTER stock_item_id,
        ADD INDEX idx_order_item_costs_semi_item_id (semi_item_id),
        ADD CONSTRAINT fk_order_item_costs_semi_item
          FOREIGN KEY (semi_item_id) REFERENCES stock_semi_items(id)
          ON DELETE SET NULL
    `);
  }

  await runSafeMigration("DROP TABLE IF EXISTS order_item_addons");
  await runSafeMigration("DROP TABLE IF EXISTS add_ons");

  await runSafeMigration("ALTER TABLE order_items DROP COLUMN addons");
  await runSafeMigration("DROP TABLE IF EXISTS restaurant_tables");

  await runSafeMigration("DROP TABLE IF EXISTS payments");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS meta_data_format_recap (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      code VARCHAR(20) NOT NULL UNIQUE,
      label VARCHAR(150) NOT NULL,
      description VARCHAR(255) NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_meta_data_format_recap_active (is_active, sort_order)
    )
  `);
  await runSafeMigration("ALTER TABLE meta_data_format_recap ADD COLUMN code VARCHAR(20) NULL AFTER id");
  await runSafeMigration("ALTER TABLE meta_data_format_recap ADD COLUMN description VARCHAR(255) NULL AFTER label");
  await runSafeMigration("ALTER TABLE meta_data_format_recap DROP COLUMN period_type");
  await runSafeMigration("ALTER TABLE meta_data_format_recap DROP COLUMN field_key");
  await runSafeMigration("ALTER TABLE meta_data_format_recap DROP COLUMN input_type");
  await runSafeMigration("ALTER TABLE meta_data_format_recap DROP COLUMN source_table");
  await runSafeMigration("ALTER TABLE meta_data_format_recap DROP COLUMN source_value_column");
  await runSafeMigration("ALTER TABLE meta_data_format_recap DROP COLUMN source_label_column");
  await runSafeMigration("ALTER TABLE meta_data_format_recap DROP COLUMN is_currency");
  await runSafeMigration("ALTER TABLE meta_data_format_recap DROP COLUMN is_required");
  await runSafeMigration("CREATE UNIQUE INDEX uniq_meta_data_format_recap_code ON meta_data_format_recap (code)");
  await runSafeMigration("CREATE INDEX idx_meta_data_format_recap_active ON meta_data_format_recap (is_active, sort_order)");

  await pool.query(
    `INSERT INTO meta_data_format_recap
      (code, label, description, is_active, sort_order)
     VALUES ?
     ON DUPLICATE KEY UPDATE
       label = VALUES(label),
       description = VALUES(description),
       is_active = VALUES(is_active),
       sort_order = VALUES(sort_order)`,
    [seedRecapFormats]
  );
  await runSafeMigration("UPDATE meta_data_format_recap SET is_active = FALSE WHERE code IS NULL");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS daily_recaps (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      format_recap_id INT UNSIGNED NOT NULL,
      recap_date DATE NOT NULL,
      user_id INT UNSIGNED NULL,
      shift_officer VARCHAR(150) NULL,
      transaction_total INT NOT NULL DEFAULT 0,
      offline_revenue DECIMAL(12,2) NOT NULL DEFAULT 0,
      online_revenue DECIMAL(12,2) NOT NULL DEFAULT 0,
      catering_revenue DECIMAL(12,2) NOT NULL DEFAULT 0,
      total_revenue DECIMAL(12,2) NOT NULL DEFAULT 0,
      hpp_total DECIMAL(12,2) NOT NULL DEFAULT 0,
      gross_profit DECIMAL(12,2) NOT NULL DEFAULT 0,
      daily_expense DECIMAL(12,2) NOT NULL DEFAULT 0,
      cash_in DECIMAL(12,2) NOT NULL DEFAULT 0,
      qris_in DECIMAL(12,2) NOT NULL DEFAULT 0,
      transfer_in DECIMAL(12,2) NOT NULL DEFAULT 0,
      cash_difference DECIMAL(12,2) NOT NULL DEFAULT 0,
      best_menu_item_id INT UNSIGNED NULL,
      best_menu_name VARCHAR(150) NULL,
      least_menu_item_id INT UNSIGNED NULL,
      least_menu_name VARCHAR(150) NULL,
      note TEXT NULL,
      created_by INT UNSIGNED NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_daily_recaps_format_recap_id (format_recap_id),
      INDEX idx_daily_recaps_date (recap_date),
      UNIQUE KEY uniq_daily_recaps_date (recap_date),
      INDEX idx_daily_recaps_user_id (user_id),
      CONSTRAINT fk_daily_recaps_format
        FOREIGN KEY (format_recap_id) REFERENCES meta_data_format_recap(id)
        ON DELETE RESTRICT,
      CONSTRAINT fk_daily_recaps_user
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON DELETE SET NULL,
      CONSTRAINT fk_daily_recaps_best_menu_item
        FOREIGN KEY (best_menu_item_id) REFERENCES menu_items(id)
        ON DELETE SET NULL,
      CONSTRAINT fk_daily_recaps_least_menu_item
        FOREIGN KEY (least_menu_item_id) REFERENCES menu_items(id)
        ON DELETE SET NULL,
      CONSTRAINT fk_daily_recaps_created_by
        FOREIGN KEY (created_by) REFERENCES users(id)
        ON DELETE SET NULL
    )
  `);
  await runSafeMigration("ALTER TABLE daily_recaps ADD COLUMN total_revenue DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER catering_revenue");
  await runSafeMigration("ALTER TABLE daily_recaps ADD COLUMN gross_profit DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER hpp_total");
  await runSafeMigration("ALTER TABLE daily_recaps ADD COLUMN cash_difference DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER transfer_in");
  // Saldo online masuk: what the online platforms (GoFood, Grab, ...) paid out.
  await runSafeMigration("ALTER TABLE daily_recaps ADD COLUMN online_in DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER transfer_in");
  await runSafeMigration("CREATE UNIQUE INDEX uniq_daily_recaps_date ON daily_recaps (recap_date)");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS weekly_recaps (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      format_recap_id INT UNSIGNED NOT NULL,
      period_start_date DATE NOT NULL,
      period_end_date DATE NOT NULL,
      total_omzet DECIMAL(12,2) NOT NULL DEFAULT 0,
      gross_profit DECIMAL(12,2) NOT NULL DEFAULT 0,
      offline_revenue DECIMAL(12,2) NOT NULL DEFAULT 0,
      online_revenue DECIMAL(12,2) NOT NULL DEFAULT 0,
      catering_revenue DECIMAL(12,2) NOT NULL DEFAULT 0,
      catering_order_count INT NOT NULL DEFAULT 0,
      top_channel VARCHAR(100) NULL,
      operational_issues TEXT NULL,
      team_evaluation TEXT NULL,
      stock_evaluation TEXT NULL,
      action_plan TEXT NULL,
      note TEXT NULL,
      created_by INT UNSIGNED NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_weekly_recaps_format_recap_id (format_recap_id),
      UNIQUE KEY uniq_weekly_recaps_period (period_start_date, period_end_date),
      CONSTRAINT fk_weekly_recaps_format
        FOREIGN KEY (format_recap_id) REFERENCES meta_data_format_recap(id)
        ON DELETE RESTRICT,
      CONSTRAINT fk_weekly_recaps_created_by
        FOREIGN KEY (created_by) REFERENCES users(id)
        ON DELETE SET NULL
    )
  `);
  await runSafeMigration("ALTER TABLE weekly_recaps ADD COLUMN catering_revenue DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER online_revenue");
  await runSafeMigration("ALTER TABLE weekly_recaps ADD COLUMN catering_order_count INT NOT NULL DEFAULT 0 AFTER catering_revenue");
  await runSafeMigration("ALTER TABLE weekly_recaps ADD COLUMN top_channel VARCHAR(100) NULL AFTER catering_order_count");
  await runSafeMigration("ALTER TABLE weekly_recaps ADD COLUMN operational_issues TEXT NULL AFTER top_channel");
  await runSafeMigration("ALTER TABLE weekly_recaps ADD COLUMN team_evaluation TEXT NULL AFTER operational_issues");
  await runSafeMigration("ALTER TABLE weekly_recaps ADD COLUMN stock_evaluation TEXT NULL AFTER team_evaluation");
  await runSafeMigration("ALTER TABLE weekly_recaps ADD COLUMN action_plan TEXT NULL AFTER stock_evaluation");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS monthly_recaps (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      format_recap_id INT UNSIGNED NOT NULL,
      period_month CHAR(7) NOT NULL,
      omzet DECIMAL(12,2) NOT NULL DEFAULT 0,
      hpp_total DECIMAL(12,2) NOT NULL DEFAULT 0,
      gross_profit DECIMAL(12,2) NOT NULL DEFAULT 0,
      estimated_net_profit DECIMAL(12,2) NOT NULL DEFAULT 0,
      catering_order_count INT NOT NULL DEFAULT 0,
      retained_menu TEXT NULL,
      evaluated_menu TEXT NULL,
      promotion_evaluation TEXT NULL,
      supplier_evaluation TEXT NULL,
      next_month_strategy TEXT NULL,
      note TEXT NULL,
      created_by INT UNSIGNED NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_monthly_recaps_format_recap_id (format_recap_id),
      UNIQUE KEY uniq_monthly_recaps_period (period_month),
      CONSTRAINT fk_monthly_recaps_format
        FOREIGN KEY (format_recap_id) REFERENCES meta_data_format_recap(id)
        ON DELETE RESTRICT,
      CONSTRAINT fk_monthly_recaps_created_by
        FOREIGN KEY (created_by) REFERENCES users(id)
        ON DELETE SET NULL
    )
  `);
  await runSafeMigration("ALTER TABLE monthly_recaps ADD COLUMN catering_order_count INT NOT NULL DEFAULT 0 AFTER estimated_net_profit");
  await runSafeMigration("ALTER TABLE monthly_recaps ADD COLUMN retained_menu TEXT NULL AFTER catering_order_count");
  await runSafeMigration("ALTER TABLE monthly_recaps ADD COLUMN evaluated_menu TEXT NULL AFTER retained_menu");
  await runSafeMigration("ALTER TABLE monthly_recaps ADD COLUMN promotion_evaluation TEXT NULL AFTER evaluated_menu");
  await runSafeMigration("ALTER TABLE monthly_recaps ADD COLUMN supplier_evaluation TEXT NULL AFTER promotion_evaluation");
  await runSafeMigration("ALTER TABLE monthly_recaps ADD COLUMN next_month_strategy TEXT NULL AFTER supplier_evaluation");

  await runSafeMigration("ALTER TABLE daily_recaps ADD COLUMN created_by_name VARCHAR(150) NULL AFTER created_by");
  await runSafeMigration("ALTER TABLE weekly_recaps ADD COLUMN created_by_name VARCHAR(150) NULL AFTER created_by");
  await runSafeMigration("ALTER TABLE monthly_recaps ADD COLUMN created_by_name VARCHAR(150) NULL AFTER created_by");
  await runSafeMigration("UPDATE daily_recaps dr JOIN users u ON u.id = dr.created_by SET dr.created_by_name = u.name WHERE dr.created_by_name IS NULL");
  await runSafeMigration("UPDATE weekly_recaps wr JOIN users u ON u.id = wr.created_by SET wr.created_by_name = u.name WHERE wr.created_by_name IS NULL");
  await runSafeMigration("UPDATE monthly_recaps mr JOIN users u ON u.id = mr.created_by SET mr.created_by_name = u.name WHERE mr.created_by_name IS NULL");

  logger.info(`MySQL Connected: ${config.dbHost}/${config.dbName}`);
};


const bootstrapDatabase = async () => {
  await connectDB();
  await ensureShoppingSchema(pool);
  await ensurePaymentSourcesSchema(pool);
  await ensurePaymentActualsSchema(pool);
  await ensureSupplySchema(pool);
  await ensureNotaSchema(pool);
  await ensureMerkSchema(pool);
  // Saldo before each change and its nota / order (after the purchase tables).
  await ensurePaymentMutationLinksSchema(pool);
  await ensureSemiItemsSchema(pool);
  await ensureWasteSchema(pool);
  await ensureOpnameSchema(pool);
  await dropRecipeIngredientFlag(pool);
  // Dipakai saat Semua / Dine In / Take Away of a recipe line (menu_item_recipes.applies_to).
  await ensureRecipeServiceSchema(pool);
  await ensureHppPendingSchema(pool);
  await ensureDayClosingSchema(pool);
  // Kategori Promo: packages of menus (categories.is_bundle, menu_item_bundle_items).
  await ensureBundleSchema(pool);
  // Bahan olahan a menu may be sold with instead (Nasi Daun Jeruk for Nasi Putih).
  await ensureIngredientSwapSchema(pool);
  // Best Seller tab of each category (modules/categories/bestSeller): Makanan,
  // Minuman, Snack, '' (not shown) or NULL (not set yet: from its name).
  await runSafeMigration("ALTER TABLE categories ADD COLUMN best_seller_group VARCHAR(20) NULL AFTER is_bundle");
  // Stiker cup: whether the menus of a category get a sticker each (Pengaturan →
  // Stiker); NULL until an admin sets it, then drinks from the name.
  await runSafeMigration("ALTER TABLE categories ADD COLUMN print_sticker BOOLEAN NULL AFTER best_seller_group");
  // Promo loyalty: a Kategori Promo menu given (free) by Tukar for a loyalty
  // reward, never sold from the grid. Which reward uses it is set in the
  // loyalty app (Program Promo). The first time, menus marked
  // by the older loyalty_reward_stamps (left in place, unused) become one.
  const menuColumns = await getColumnNames("menu_items");
  if (!menuColumns.has("is_loyalty_promo")) {
    await pool.query(
      "ALTER TABLE menu_items ADD COLUMN is_loyalty_promo BOOLEAN NOT NULL DEFAULT FALSE AFTER is_available"
    );
    if (menuColumns.has("loyalty_reward_stamps")) {
      await pool.query("UPDATE menu_items SET is_loyalty_promo = TRUE WHERE loyalty_reward_stamps IS NOT NULL");
    }
  }
  // Deskripsi of a menu (menu form), shown on the website (public API).
  if (!menuColumns.has("description")) {
    await pool.query("ALTER TABLE menu_items ADD COLUMN description TEXT NULL AFTER name");
  }
  // Pengaturan → API: outside services and their keys (loyalty moved in from .env).
  await ensureApiIntegrationsSchema(pool);
  // Loyalty stamps: whether loyalty answered for each order (orders.loyalty_synced_at).
  await ensureLoyaltySyncSchema(pool);
  // Bahan, menus and recipes of the COGS sheet, once per database (add-only).
  await seedCogsSheet();
  // Its menus into the sheet's tabs as categories (Black Coffee ... Roti), once.
  await seedCogsCategories();
  // Tabs added to the sheet since then (Minuman Botol), once.
  await seedSheetCategoryTabs();
  // Hot tab copies of Ice menus, and the tabs' menus on the POS, once.
  await seedCogsMenuFill();
  // Catches average costs changed outside the app (e.g. in phpMyAdmin).
  // Also prices the recipes the COGS seed just added.
  await refreshMenuCosts(pool);
};

module.exports = { bootstrapDatabase, connectDB };
