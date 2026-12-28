// Regression tests for bugs fixed after the modular refactor. Each runs
// against the real server on a disposable database (see tests/helpers).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { after, before, describe, it } = require("node:test");
const {
  BACKEND_DIR,
  dropTestDatabase,
  openTestPool,
  startServer,
} = require("../helpers/testServer");
const { KEY: CLAUDE_KEY, SHEET_LINK, startFakeClaude } = require("../helpers/fakeClaude");

const DATABASE = "pos_regression_test";
const PORT = 18741;
const CLAUDE_PORT = 18742;
const UPLOAD_DIR = path.join(BACKEND_DIR, "uploads", "menu");
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

let server;
let db;
const cookies = {};

// Pusher keys for the test server (a real .env's are not used; tests send no
// event to Pusher, see infrastructure/realtime/pusher).
Object.assign(process.env, {
  PUSHER_APP_ID: "1000001",
  PUSHER_KEY: "test-key",
  PUSHER_SECRET: "test-secret",
  PUSHER_CLUSTER: "ap1",
  PUSHER_CHANNEL: "private-pos-test",
  // Only requests with an X-Forwarded-For address count (see rateLimit).
  RATE_LIMIT_API_PER_MINUTE: "30",
  // Konsumsi Crew open all day here (the 12:00 rule: tests/unit/crewOrder).
  CREW_MEAL_START_HOUR: "0",
  // Claude and Google Sheets are played by tests/helpers/fakeClaude.
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${CLAUDE_PORT}`,
  GOOGLE_SHEETS_URL: `http://127.0.0.1:${CLAUDE_PORT}`,
});

// A Buang as multipart: its fields and photos (bukti foto).
const wasteForm = (fields, photos = 1) => {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
  for (let index = 0; index < photos; index += 1) {
    form.append("files", new Blob([TINY_PNG], { type: "image/png" }), `buang-${index + 1}.png`);
  }
  return form;
};

const request = async (method, urlPath, { as, body } = {}) => {
  const headers = {};
  if (as) headers.Cookie = cookies[as];
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${server.baseUrl}${urlPath}`, { method, headers, body: payload });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: response.status, body: json, setCookie: response.headers.get("set-cookie") };
};

// The first account needs nobody logged in; the admin makes the others.
const signUp = async (as, role) => {
  const email = `${as}@regression.test`;
  await request("POST", "/api/user/register", {
    as: cookies.admin ? "admin" : undefined,
    body: { name: as, phone: "1", email, password: "secret-pass", role },
  });
  const login = await request("POST", "/api/user/login", {
    body: { email, password: "secret-pass" },
  });
  cookies[as] = login.setCookie.split(";")[0];
};

const restartServer = async () => {
  await server.stop();
  server = await startServer({ database: DATABASE, port: PORT });
};

describe("regressions", () => {
  before(async () => {
    await dropTestDatabase(DATABASE);
    server = await startServer({ database: DATABASE, port: PORT });
    db = openTestPool(DATABASE);
    await signUp("admin", "admin");
    await signUp("cashier", "cashier");
  });

  after(async () => {
    if (server) await server.stop();
    if (db) await db.end();
    await dropTestDatabase(DATABASE);
  });

  it("shows a browser the status page at /, and other callers the JSON greeting", async () => {
    const page = await fetch(`${server.baseUrl}/`, {
      headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
    });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const html = await page.text();
    assert.match(html, /Terhubung/);
    assert.match(html, /<svg /);

    const api = await request("GET", "/");
    assert.deepEqual([api.status, api.body], [200, { message: "Hello from POS Server!" }]);
  });

  it("seeds the COGS sheet once, adding only what is missing", async () => {
    const [runs] = await db.query("SELECT name FROM seed_runs ORDER BY name");
    assert.deepEqual(runs.map((run) => run.name), [
      "cogs-categories-2026-11", "cogs-category-tabs-2026-11", "cogs-menus-2026-11", "cogs-sheet-2026-11",
      // The old per-bahan-olahan pengganti copied once into each menu's Pilihan.
      "menu_semi_substitutes_from_semi_rules",
      // The QRIS fee of old notas, saved once, and given back once up to
      // Rp100.000 (bootstrap/orderTotalsSchema).
      "orders_qris_fee_free_limit", "orders_qris_fee_v1",
    ]);

    // The oldest menu of that name (a Hot tab copy comes later).
    const recipeOf = async (menuName) => {
      const [rows] = await db.query(
        `SELECT si.name, r.quantity
         FROM menu_item_recipes r
         JOIN stock_raw_items si ON si.id = r.stock_item_id
         WHERE r.menu_item_id = (SELECT MIN(id) FROM menu_items WHERE name = ?)
         ORDER BY r.sort_order`,
        [menuName]
      );
      return rows.map((row) => [row.name, Number(row.quantity)]);
    };

    // A new menu is priced as the sheet; the menu fill seed puts it on the POS.
    const [[montblanc]] = await db.query(
      `SELECT mi.is_available, c.name AS category, mip.regular_price
       FROM menu_items mi
       JOIN categories c ON c.id = mi.category_id
       JOIN menu_item_prices mip ON mip.menu_item_id = mi.id
       WHERE mi.name = 'Montblanc'`
    );
    assert.deepEqual(
      [montblanc.is_available, montblanc.category, Number(montblanc.regular_price)],
      [1, "Black Coffee", 23000]
    );
    assert.deepEqual(await recipeOf("Montblanc"), [
      ["ESPRESSO", 8], ["DIAMOND JUICE", 55], ["WATER", 50], ["WHIPPING CREAM", 15],
      ["FRESHMILK", 10], ["CUP", 1], ["SEDOTAN", 1],
    ]);
    // An existing recipe stays as it is; an empty one is filled from the sheet.
    assert.deepEqual(await recipeOf("Americano"), [["ESPRESSO", 8], ["WATER", 100], ["CUP", 1]]);
    assert.deepEqual(await recipeOf("Kentang Goreng"), [
      ["KENTANG BEKU", 120], ["SAOS", 1], ["FOOD TRAY M", 1], ["MINYAK", 1],
    ]);
    assert.deepEqual(await recipeOf("Milo Dino"), []);

    // A new bahan starts with one pack; an existing one keeps its stock.
    const [[telur]] = await db.query(
      "SELECT unit, stock, unit_cost, stock_value FROM stock_raw_items WHERE name = 'TELUR'"
    );
    assert.deepEqual(
      [telur.unit, Number(telur.stock), telur.unit_cost, Number(telur.stock_value)],
      ["pcs", 16, 1750, 28000]
    );
    const [[espresso]] = await db.query("SELECT stock FROM stock_raw_items WHERE name = 'ESPRESSO'");
    assert.equal(Number(espresso.stock), 999);
    const [[roti]] = await db.query(
      `SELECT c.name FROM menu_items mi JOIN categories c ON c.id = mi.category_id
       WHERE mi.name = 'Roti Kukus Coklat'`
    );
    // The category seed then moves it to the sheet's Roti tab.
    assert.equal(roti.name, "Roti");

    // It runs once: a seeded menu the admin deletes stays deleted.
    const [[sprite]] = await db.query("SELECT id FROM menu_items WHERE name = 'Sprite'");
    assert.equal((await request("DELETE", `/api/menu-item/${sprite.id}`, { as: "admin" })).status, 200);
    await restartServer();
    const [[counts]] = await db.query(
      "SELECT SUM(name = 'Sprite') AS sprite, SUM(name = 'Montblanc') AS montblanc FROM menu_items"
    );
    assert.deepEqual([Number(counts.sprite), Number(counts.montblanc)], [0, 1]);
  });

  it("arranges the sheet's menus into its tabs as categories, once", async () => {
    // The category of the oldest menu of that name (a Hot tab copy comes later).
    const categoryOf = async (menuName) => {
      const [[row]] = await db.query(
        `SELECT c.name FROM menu_items mi JOIN categories c ON c.id = mi.category_id
         WHERE mi.name = ? ORDER BY mi.id LIMIT 1`,
        [menuName]
      );
      return row?.name;
    };
    const [categories] = await db.query(
      "SELECT name, is_active FROM categories ORDER BY CASE WHEN sort_order > 0 THEN sort_order ELSE 9999 END, id"
    );
    // The tabs from Black Coffee to Roti come first; "Non Coffee" reuses Non-Coffee.
    assert.deepEqual(categories.slice(0, 13).map((category) => category.name), [
      "Black Coffee", "Hot Black Coffee", "White Coffee", "Hot White Coffee", "Matcha Series", "Non-Coffee",
      "Tea Based", "Minuman Botol", "Minuman Kaleng", "Snack", "Nasi Goreng", "Rice Bowl", "Roti",
    ]);
    assert.deepEqual(
      await Promise.all(
        ["Americano", "Longblack", "Cafe Latte", "Matcha Coffee", "Matcha", "Thai Tea", "Coca-Cola",
          "Nasi Goreng Special", "Fried Egg Rice Bowl", "Roti Kukus Coklat"].map(categoryOf)
      ),
      ["Black Coffee", "Hot Black Coffee", "White Coffee", "Hot White Coffee", "Matcha Series", "Tea Based",
        "Minuman Kaleng", "Nasi Goreng", "Rice Bowl", "Roti"]
    );
    // Each tab has its own icon, a reused category too.
    const [icons] = await db.query(
      `SELECT icon FROM categories
       WHERE name IN ('Black Coffee', 'Hot Black Coffee', 'Hot White Coffee', 'Non-Coffee', 'Tea Based',
                      'Minuman Botol', 'Minuman Kaleng')
       ORDER BY sort_order`
    );
    assert.deepEqual(icons.map((row) => row.icon), [
      "\u2615\uFE0F", "\u{1F525}", "\u2668\uFE0F", "\u{1F9CB}", "\u{1FAD6}", "\u{1F37E}", "\u{1F964}",
    ]);
    // A menu not on the sheet stays; an emptied category is turned off.
    assert.equal(await categoryOf("Vanilla Latte"), "Coffee");
    const isActive = (name) => Boolean(categories.find((category) => category.name === name)?.is_active);
    assert.deepEqual([isActive("Coffee"), isActive("Roti Kukus")], [true, false]);

    // Run again on a package offering every Coffee menu: it keeps offering those
    // menus where they move, and stays sellable.
    const [[coffee]] = await db.query("SELECT id FROM categories WHERE name = 'Coffee'");
    const promo = await request("POST", "/api/category", {
      as: "admin",
      body: { name: "Promo Seed", icon: "🏷️", isBundle: true },
    });
    const paket = await request("POST", "/api/menu-item", {
      as: "admin",
      body: {
        categoryId: promo.body.data.id, name: "Paket Kopi Seed", price: 15000,
        bundleChoices: [{ categoryId: coffee.id, quantity: 1 }],
      },
    });
    assert.equal(paket.status, 201, JSON.stringify(paket.body));
    await db.query(
      "UPDATE menu_items SET category_id = ? WHERE name = 'Cafe Latte' ORDER BY id LIMIT 1",
      [coffee.id]
    );
    await db.query("DELETE FROM seed_runs WHERE name = 'cogs-categories-2026-11'");
    await restartServer();

    // The Ice Cafe Latte moves back; its Hot copy stays in Hot White Coffee.
    assert.equal(await categoryOf("Cafe Latte"), "White Coffee");
    const [cafeLatteCategories] = await db.query(
      `SELECT c.name FROM menu_items mi JOIN categories c ON c.id = mi.category_id
       WHERE mi.name = 'Cafe Latte' ORDER BY mi.id`
    );
    assert.deepEqual(cafeLatteCategories.map((row) => row.name), ["White Coffee", "Hot White Coffee"]);
    const [offered] = await db.query(
      `SELECT mi.name FROM menu_item_bundle_choice_menus o
       JOIN menu_item_bundle_choices bc ON bc.id = o.bundle_choice_id
       JOIN menu_items mi ON mi.id = o.menu_item_id
       WHERE bc.bundle_menu_item_id = ? ORDER BY mi.name`,
      [paket.body.data.id]
    );
    assert.ok(offered.some((row) => row.name === "Cafe Latte"));
    assert.ok(offered.some((row) => row.name === "Vanilla Latte"));
    const [[cafeLatte]] = await db.query(
      "SELECT id, category_id FROM menu_items WHERE name = 'Cafe Latte' ORDER BY id LIMIT 1"
    );
    const order = await request("POST", "/api/order", {
      as: "cashier",
      body: {
        customerDetails: { name: "Seed" },
        orderType: "Offline",
        orderStatus: "In Progress",
        bills: { total: 15000, tax: 0, totalWithTax: 15000 },
        items: [{
          id: `${promo.body.data.id}-${paket.body.data.id}~1`, sourceMenuItemId: paket.body.data.id,
          name: "Paket Kopi Seed", quantity: 1, pricePerQuantity: 15000, price: 15000,
          bundleChoices: [{ menuItemId: cafeLatte.id, quantity: 1 }],
        }],
        paymentMethod: "Cash",
        allowNegativeStock: true,
      },
    });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    assert.equal((await request("DELETE", `/api/order/${order.body.data.id}`, { as: "admin" })).status, 200);
    assert.equal((await request("DELETE", `/api/menu-item/${paket.body.data.id}`, { as: "admin" })).status, 200);
  });

  it("adds a tab added to the sheet later (Minuman Botol) as a category after the tab before it, once", async () => {
    const orderedNames = async () => {
      const [rows] = await db.query(
        "SELECT name FROM categories ORDER BY CASE WHEN sort_order > 0 THEN sort_order ELSE 9999 END, id"
      );
      return rows.map((row) => row.name);
    };
    const countBotol = async () => {
      const [[row]] = await db.query("SELECT COUNT(*) AS n FROM categories WHERE name = 'Minuman Botol'");
      return Number(row.n);
    };

    // A database whose sheet categories were arranged before the tab existed.
    await db.query("DELETE FROM categories WHERE name = 'Minuman Botol'");
    await db.query("DELETE FROM seed_runs WHERE name = 'cogs-category-tabs-2026-11'");
    const withoutBotol = await orderedNames();
    await restartServer();

    const withBotol = await orderedNames();
    const teaBased = withoutBotol.indexOf("Tea Based");
    assert.deepEqual(withBotol, [
      ...withoutBotol.slice(0, teaBased + 1), "Minuman Botol", ...withoutBotol.slice(teaBased + 1),
    ]);
    const [[botol]] = await db.query("SELECT icon, tax, is_active, is_bundle FROM categories WHERE name = 'Minuman Botol'");
    assert.deepEqual({ ...botol }, { icon: "\u{1F37E}", tax: null, is_active: 1, is_bundle: 0 });

    // Deleted by the admin: it is not made again.
    await db.query("DELETE FROM categories WHERE name = 'Minuman Botol'");
    await restartServer();
    assert.equal(await countBotol(), 0);

    // Made by the admin before the seed ran: kept as it is, not doubled.
    await db.query(
      "INSERT INTO categories (name, icon, is_active, sort_order) VALUES ('Minuman Botol', '\u{1F9C3}', TRUE, 999)"
    );
    await db.query("DELETE FROM seed_runs WHERE name = 'cogs-category-tabs-2026-11'");
    await restartServer();
    assert.equal(await countBotol(), 1);
    const [[kept]] = await db.query("SELECT icon, sort_order FROM categories WHERE name = 'Minuman Botol'");
    assert.deepEqual({ ...kept }, { icon: "\u{1F9C3}", sort_order: 999 });

    // Back where a fresh database has it.
    await db.query("DELETE FROM categories WHERE name = 'Minuman Botol'");
    await db.query("DELETE FROM seed_runs WHERE name = 'cogs-category-tabs-2026-11'");
    await restartServer();
    assert.deepEqual(await orderedNames(), withBotol);
  });

  it("gives the Hot tabs same-named menus and puts the tabs' menus on the POS, once", async () => {
    const menusIn = async (categoryName) => {
      const [rows] = await db.query(
        `SELECT mi.id, mi.name, mi.is_available, mip.regular_price, mip.hpp_cost
         FROM menu_items mi
         JOIN categories c ON c.id = mi.category_id
         JOIN menu_item_prices mip ON mip.menu_item_id = mi.id
         WHERE c.name = ? ORDER BY mi.name`,
        [categoryName]
      );
      return rows;
    };
    const hotBlack = await menusIn("Hot Black Coffee");
    assert.deepEqual(hotBlack.map((menu) => menu.name), ["Americano", "Longblack", "On The Rock Espresso"]);
    assert.deepEqual((await menusIn("Hot White Coffee")).map((menu) => menu.name), [
      "Aren Latte", "Berry Coffee Milk", "Butterscotch Latte", "Cafe Latte", "Cappuccino", "Caramel Latte",
      "Matcha Coffee",
    ]);

    // A Hot copy has the Ice menu's price and the Hot tab's recipe, and is on the POS.
    const [[ice]] = await db.query(
      `SELECT mip.regular_price, mip.hpp_cost FROM menu_items mi JOIN menu_item_prices mip ON mip.menu_item_id = mi.id
       WHERE mi.name = 'Americano' ORDER BY mi.id LIMIT 1`
    );
    const hot = hotBlack.find((menu) => menu.name === "Americano");
    // Its recipe costs nothing here (no purchase prices), so it holds the Ice HPP.
    assert.deepEqual(
      [Number(hot.regular_price), hot.is_available, Number(hot.hpp_cost)],
      [Number(ice.regular_price), 1, Number(ice.hpp_cost)]
    );
    const [recipe] = await db.query(
      `SELECT si.name, r.quantity FROM menu_item_recipes r
       JOIN stock_raw_items si ON si.id = r.stock_item_id
       WHERE r.menu_item_id = ? ORDER BY r.sort_order`,
      [hot.id]
    );
    assert.deepEqual(recipe.map((row) => [row.name, Number(row.quantity)]), [
      ["ESPRESSO", 8], ["WATER", 100], ["CUP", 1],
    ]);
    // The bahan and menus the COGS seed missed: no stock, the sheet's COGS and recipe.
    const [[evaporasi]] = await db.query(
      "SELECT unit, stock, unit_cost, stock_value FROM stock_raw_items WHERE name = 'EVAPORASI'"
    );
    assert.deepEqual(
      [evaporasi.unit, Number(evaporasi.stock), evaporasi.unit_cost, Number(evaporasi.stock_value)],
      ["ml", 0, 36, 0]
    );
    const [[sauceBahan]] = await db.query(
      "SELECT COUNT(*) AS n FROM stock_raw_items WHERE name IN ('KUNING TELUR ASIN', 'KECAP INGGRIS', 'CLEO 220 ml')"
    );
    assert.equal(Number(sauceBahan.n), 3);
    const [[salted]] = await db.query(
      `SELECT mi.id, mi.is_available, c.name AS category, mip.regular_price
       FROM menu_items mi
       JOIN categories c ON c.id = mi.category_id
       JOIN menu_item_prices mip ON mip.menu_item_id = mi.id
       WHERE mi.name = 'Salted Creamy Latte'`
    );
    assert.deepEqual(
      [salted.is_available, salted.category, Number(salted.regular_price)],
      [1, "White Coffee", 23000]
    );
    const [saltedRecipe] = await db.query(
      `SELECT si.name, r.quantity FROM menu_item_recipes r
       JOIN stock_raw_items si ON si.id = r.stock_item_id
       WHERE r.menu_item_id = ? ORDER BY r.sort_order`,
      [salted.id]
    );
    assert.deepEqual(saltedRecipe.map((row) => [row.name, Number(row.quantity)]), [
      ["ESPRESSO", 8], ["FRESHMILK", 120], ["EVAPORASI", 30], ["CREAMER", 15],
      ["SIRUP SALTED CARAMEL", 15], ["SEA SALT", 20], ["CUP", 1], ["SEDOTAN", 1],
    ]);
    // The menus the COGS seed added without a photo are on the POS too.
    const [seeded] = await db.query(
      `SELECT name, is_available FROM menu_items
       WHERE name IN ('Matcha Coffee', 'Coca-Cola', 'Roti Kukus Coklat') ORDER BY name`
    );
    assert.deepEqual(seeded.map((row) => [row.name, row.is_available]), [
      ["Coca-Cola", 1], ["Matcha Coffee", 1], ["Roti Kukus Coklat", 1],
    ]);

    // It runs once: a Hot copy the admin deletes and a menu turned off stay so.
    assert.equal((await request("DELETE", `/api/menu-item/${hot.id}`, { as: "admin" })).status, 200);
    const [[vanilla]] = await db.query("SELECT id, is_available, image_path FROM menu_items WHERE name = 'Vanilla Latte'");
    await db.query("UPDATE menu_items SET is_available = FALSE WHERE name IN ('Coca-Cola', 'Vanilla Latte')");
    await db.query("UPDATE menu_items SET image_path = NULL WHERE id = ?", [vanilla.id]);
    await restartServer();
    const americanoCount = async () => {
      const [[row]] = await db.query("SELECT COUNT(*) AS n FROM menu_items WHERE name = 'Americano'");
      return Number(row.n);
    };
    assert.equal(await americanoCount(), 1);

    // Run again: the copy comes back once; a menu with a photo or off the
    // sheet's tabs stays off.
    await db.query("UPDATE menu_items SET image_path = '/uploads/menu/coca-cola.png' WHERE name = 'Coca-Cola'");
    // As on the live POS: CLEO bought as CLEO 200 ML, MICIN not there yet.
    await db.query(
      "UPDATE stock_raw_items SET name = 'CLEO 200 ML', stock = 96, unit_cost = 783, stock_value = 75200 WHERE name = 'CLEO 220 ml'"
    );
    await db.query("DELETE FROM stock_raw_items WHERE name = 'MICIN'");
    const stockRows = async () => {
      const [rows] = await db.query("SELECT id, name, stock, unit_cost, stock_value FROM stock_raw_items ORDER BY id");
      return rows.map((row) => [row.id, row.name, Number(row.stock), row.unit_cost, Number(row.stock_value)]);
    };
    const liveStock = await stockRows();
    await db.query("DELETE FROM seed_runs WHERE name = 'cogs-menus-2026-11'");
    await restartServer();
    assert.equal(await americanoCount(), 2);
    // The live stock, COGS and asset values stay; only the missing bahan is added, empty.
    const stockAfter = await stockRows();
    assert.deepEqual(stockAfter.slice(0, liveStock.length), liveStock);
    assert.deepEqual(stockAfter.slice(liveStock.length).map((row) => row.slice(1)), [["MICIN", 0, 500, 0]]);
    await db.query("UPDATE stock_raw_items SET name = 'CLEO 220 ml' WHERE name = 'CLEO 200 ML'");
    const [[saltedCount]] = await db.query(
      "SELECT COUNT(*) AS n FROM menu_items WHERE name = 'Salted Creamy Latte'"
    );
    assert.equal(Number(saltedCount.n), 1);
    const [stayedOff] = await db.query(
      "SELECT name, is_available FROM menu_items WHERE name IN ('Coca-Cola', 'Vanilla Latte') ORDER BY name"
    );
    assert.deepEqual(stayedOff.map((row) => [row.name, row.is_available]), [["Coca-Cola", 0], ["Vanilla Latte", 0]]);
    await db.query("UPDATE menu_items SET is_available = TRUE, image_path = NULL WHERE name = 'Coca-Cola'");
    await db.query("UPDATE menu_items SET is_available = ?, image_path = ? WHERE id = ?", [
      vanilla.is_available, vanilla.image_path, vanilla.id,
    ]);
  });

  it("returns 404 instead of crashing when the recap format is inactive", async () => {
    await db.query("UPDATE meta_data_format_recap SET is_active = FALSE WHERE code = 'weekly'");
    try {
      const response = await request("POST", "/api/recap/weekly", {
        as: "admin",
        body: { periodStartDate: "2026-01-05", periodEndDate: "2026-01-11" },
      });
      assert.equal(response.status, 404);
      assert.equal(response.body.message, "Recap format not found!");
    } finally {
      await db.query("UPDATE meta_data_format_recap SET is_active = TRUE WHERE code = 'weekly'");
    }
  });

  it("rejects cash methods that are not own keys of the method map", async () => {
    const daily = await request("POST", "/api/recap/daily", {
      as: "admin",
      body: { recapDate: "2026-01-02" },
    });
    assert.equal(daily.status, 201);

    for (const method of ["constructor", "toString", "__proto__"]) {
      const response = await request("PATCH", `/api/recap/daily/${daily.body.data.id}/cash`, {
        as: "admin",
        body: { method, amount: 1000 },
      });
      assert.equal(response.status, 400, method);
      assert.equal(response.body.message, "Metode kas tidak valid.");
    }
  });

  it("tells the frontend to listen on Pusher and lets only logged-in users into its private channel", async () => {
    const realtime = await request("GET", "/api/realtime/config");
    assert.equal(realtime.status, 200);
    // Never the secret.
    assert.deepEqual(realtime.body.data, {
      provider: "pusher",
      key: "test-key",
      cluster: "ap1",
      channel: "private-pos-test",
    });

    const auth = (as, body) => request("POST", "/api/realtime/pusher/auth", { as, body });
    const subscription = { socket_id: "123.456", channel_name: "private-pos-test" };
    assert.equal((await auth(undefined, subscription)).status, 401);

    const signed = await auth("cashier", subscription);
    assert.equal(signed.status, 200, JSON.stringify(signed.body));
    const signature = require("node:crypto")
      .createHmac("sha256", "test-secret")
      .update("123.456:private-pos-test")
      .digest("hex");
    assert.deepEqual(signed.body, { auth: `test-key:${signature}` });

    assert.equal((await auth("cashier", { ...subscription, channel_name: "private-other" })).status, 403);
    assert.equal((await auth("cashier", { ...subscription, socket_id: "abc" })).status, 403);
  });

  it("records a free promo (Harga 0, Diskon 100%) at the normal price of the menus it gave", async () => {
    const categoryOf = async (body) => (await request("POST", "/api/category", { as: "admin", body })).body.data;
    const promo = await categoryOf({ name: "Promo Gratis", icon: "🏷️", isBundle: true });
    const minuman = await categoryOf({ name: "Minuman Gratis", icon: "🥤" });
    const menuOf = async (body) => {
      const created = await request("POST", "/api/menu-item", { as: "admin", body });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body.data;
    };
    const americano = await menuOf({ categoryId: minuman.id, name: "Americano Gratis", price: 15000, hppCost: 3000 });
    const lemonTea = await menuOf({ categoryId: minuman.id, name: "Lemon Tea Gratis", price: 13000, hppCost: 2000 });
    const croissant = await menuOf({ categoryId: minuman.id, name: "Croissant Gratis", price: 12000, hppCost: 4000 });
    // A Croissant, plus Americano or Lemon Tea.
    const contents = {
      bundleItems: [{ menuItemId: croissant.id, quantity: 1 }],
      bundleChoices: [{ categoryId: null, label: "Minuman", quantity: 1, menuItemIds: [americano.id, lemonTea.id] }],
    };
    const free = await menuOf({ categoryId: promo.id, name: "Review Gratis", price: 0, discountPercent: 100, ...contents });
    const paid = await menuOf({ categoryId: promo.id, name: "Review Berharga", price: 15000, discountPercent: 100, ...contents });

    const order = await request("POST", "/api/order", {
      as: "cashier",
      body: {
        customerDetails: { name: "Gratis" },
        orderType: "Offline",
        orderStatus: "In Progress",
        bills: { total: 0, tax: 0, totalWithTax: 0 },
        items: [free, paid].map((menu, index) => ({
          id: `${promo.id}-${menu.id}-gratis`,
          sourceMenuItemId: menu.id,
          name: menu.name,
          quantity: 2,
          pricePerQuantity: menu.regularPrice ?? menu.price,
          price: 0,
          discountPercent: 100,
          bundleChoices: [{ menuItemId: index ? americano.id : lemonTea.id, quantity: 1 }],
        })),
        paymentMethod: "Cash",
      },
    });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    const lines = order.body.data.items.map(({ name, price, discountPercent, discountAmount }) => ({
      name, price, discountPercent, discountAmount,
    }));
    assert.deepEqual(lines, [
      // 2 x (Croissant 12.000 + the picked Lemon Tea 13.000).
      { name: "Review Gratis", price: 0, discountPercent: 100, discountAmount: 50000 },
      // A priced promo keeps its own price as the discount.
      { name: "Review Berharga", price: 0, discountPercent: 100, discountAmount: 30000 },
    ]);
  });

  it("records a Konsumsi Crew: free for the crew member, stock and HPP as usual, its value apart", async () => {
    const category = (await request("POST", "/api/category", { as: "admin", body: { name: "Crew Cat", icon: "x" } })).body.data;
    const created = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: category.id, name: "Kopi Crew", price: 15000, hppCost: 4000 },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const kopi = created.body.data;
    const crewOrder = (name) =>
      request("POST", "/api/order", {
        as: "cashier",
        body: {
          customerDetails: { name, phone: "0812" },
          orderType: "Crew",
          orderStatus: "In Progress",
          bills: { total: 30000, tax: 0, totalWithTax: 30000 },
          items: [{
            id: `${category.id}-${kopi.id}`,
            sourceMenuItemId: kopi.id,
            name: "Kopi Crew",
            quantity: 2,
            pricePerQuantity: 15000,
            price: 30000,
          }],
          paymentMethod: "Tunai",
        },
      });

    const unnamed = await crewOrder("Guest");
    assert.equal(unnamed.status, 400);
    assert.equal(unnamed.body.message, "Isi nama crew.");

    const order = await crewOrder("Budi");
    assert.equal(order.status, 201, JSON.stringify(order.body));
    const saved = order.body.data;
    assert.deepEqual(
      [saved.orderType, saved.customerDetails.name, saved.paymentMethod, saved.bills.totalWithTax],
      ["Crew", "Budi", "Crew", 0]
    );
    const [line] = saved.items;
    // Free, its normal price kept as what was given; HPP as for a sale.
    assert.deepEqual(
      [line.price, line.discountPercent, line.discountAmount, Number(line.hppCost)],
      [0, 100, 30000, 4000]
    );
  });

  it("keeps a catatan on each menu ordered, not on the whole nota", async () => {
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: category.id, name: "Es Teh Catatan", price: 8000 },
    });
    const menuItemId = menu.body.data.id;
    const line = (overrides) => ({
      id: `${category.id}-${menuItemId}`,
      sourceMenuItemId: menuItemId,
      name: "Es Teh Catatan",
      quantity: 1,
      pricePerQuantity: 8000,
      price: 8000,
      ...overrides,
    });

    const order = await request("POST", "/api/order", {
      as: "cashier",
      body: {
        customerDetails: { name: "Catatan" },
        orderType: "Offline",
        orderStatus: "In Progress",
        bills: { total: 24000, tax: 0, totalWithTax: 24000 },
        items: [
          line({ quantity: 2, price: 16000, note: "  less sugar  " }),
          line({ id: `${category.id}-${menuItemId}~2`, note: "x".repeat(300) }),
          line({ id: `${category.id}-${menuItemId}~3`, note: "   " }),
        ],
        paymentMethod: "Cash",
        // An old frontend's note for the whole nota is no longer kept.
        note: "catatan nota lama",
        allowNegativeStock: true,
      },
    });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    assert.deepEqual(
      order.body.data.items.map((item) => item.note),
      ["less sugar", "x".repeat(255), ""]
    );
    const [rows] = await db.query("SELECT note FROM order_items WHERE order_id = ? ORDER BY id", [order.body.data.id]);
    assert.deepEqual(rows.map((row) => row.note), ["less sugar", "x".repeat(255), null]);
    const [[saved]] = await db.query("SELECT note FROM orders WHERE id = ?", [order.body.data.id]);
    assert.equal(saved.note, null);

    // The catatan survive a restart: boot no longer drops order_items.note.
    await restartServer();
    const reloaded = await request("GET", `/api/order/${order.body.data.id}`, { as: "cashier" });
    assert.equal(reloaded.body.data.items[0].note, "less sugar");
    assert.equal((await request("DELETE", `/api/order/${order.body.data.id}`, { as: "admin" })).status, 200);
  });

  it("gives the QRIS fee of old notas up to Rp100.000 back once, what was paid staying the same", async () => {
    const FEE_SEED = "orders_qris_fee_free_limit";
    const OLD = [
      // customer, order type, payment, qris_fee, net_total
      ["FEE-KECIL", "Offline", "QRIS", 322, 45678],
      ["FEE-PAS", "Offline", "Non Tunai (QRIS)", 700, 99300],
      ["FEE-BESAR", "Offline", "QRIS", 1050, 148950],
      ["FEE-TUNAI", "Offline", "Tunai", 0, 50000],
    ];
    const names = OLD.map(([name]) => name);
    await db.query(
      `INSERT INTO orders (customer_name, order_type, payment_method, qris_fee, net_total, order_status, order_date, subtotal)
       VALUES ?`,
      [OLD.map((row) => [...row, "Completed", "2026-09-10 10:00:00", row[3] + row[4]])]
    );
    const figures = async () => {
      const [rows] = await db.query(
        "SELECT customer_name, qris_fee, net_total FROM orders WHERE customer_name IN (?) ORDER BY id", [names]
      );
      return rows.map((row) => [row.customer_name, Number(row.qris_fee), Number(row.net_total)]);
    };
    const corrected = [
      ["FEE-KECIL", 0, 46000], ["FEE-PAS", 0, 100000], ["FEE-BESAR", 1050, 148950], ["FEE-TUNAI", 0, 50000],
    ];
    try {
      await db.query("DELETE FROM seed_runs WHERE name = ?", [FEE_SEED]);
      await restartServer();
      assert.deepEqual(await figures(), corrected);

      // Once only: a fee saved later is left as it is.
      await db.query("UPDATE orders SET qris_fee = 322, net_total = 45678 WHERE customer_name = 'FEE-KECIL'");
      await restartServer();
      assert.deepEqual((await figures())[0], ["FEE-KECIL", 322, 45678]);
    } finally {
      await db.query("DELETE FROM orders WHERE customer_name IN (?)", [names]);
    }
  });

  it("saves the QRIS fee and uang bersih with the nota, and the platform's cut", async () => {
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: category.id, name: "Paket Biaya QRIS", price: 294000 },
    });
    const menuItemId = menu.body.data.id;
    const sell = (price, overrides = {}) =>
      request("POST", "/api/order", {
        as: "cashier",
        body: {
          customerDetails: { name: "Biaya" },
          orderType: "Offline",
          orderStatus: "In Progress",
          bills: { total: price, tax: 0, totalWithTax: price },
          items: [{ id: `${category.id}-${menuItemId}`, sourceMenuItemId: menuItemId, name: "Paket Biaya QRIS", quantity: 1, pricePerQuantity: price, price }],
          paymentMethod: "QRIS",
          allowNegativeStock: true,
          ...overrides,
        },
      });
    const savedRow = async (id) => {
      const [[row]] = await db.query(
        `SELECT o.subtotal, o.qris_fee, o.net_total, op.platform_fee
         FROM orders o LEFT JOIN order_platforms op ON op.order_id = o.id WHERE o.id = ?`,
        [id]
      );
      return [row.subtotal, row.qris_fee, row.net_total, row.platform_fee];
    };

    // Above Rp100.000: 0.7% of the whole amount; the struk still says 294.000.
    const qris = await sell(294000);
    assert.equal(qris.status, 201, JSON.stringify(qris.body));
    const { totalWithTax, qrisFee, netTotal, tax } = qris.body.data.bills;
    assert.deepEqual([totalWithTax, qrisFee, netTotal, tax], [294000, 2058, 291942, 0]);
    assert.deepEqual(await savedRow(qris.body.data.id), ["294000.00", "2058.00", "291942.00", null]);

    // Up to Rp100.000, or paid in cash: no fee.
    const small = await sell(46000);
    assert.deepEqual(await savedRow(small.body.data.id), ["46000.00", "0.00", "46000.00", null]);
    const cash = await sell(294000, { paymentMethod: "Tunai" });
    assert.deepEqual(await savedRow(cash.body.data.id), ["294000.00", "0.00", "294000.00", null]);

    // Online: the platform's cut is order_platforms.platform_fee, no QRIS fee.
    const online = await sell(232000, {
      orderType: "Online",
      orderPlatform: "ShopeeFood",
      platformTax: 106329,
      bills: { total: 232000, tax: 0, totalWithTax: 125671 },
      paymentMethod: "ShopeeFood",
    });
    assert.equal(online.status, 201, JSON.stringify(online.body));
    assert.equal(online.body.data.platformTax, 106329);
    assert.deepEqual(await savedRow(online.body.data.id), ["232000.00", "0.00", "125671.00", "106329.00"]);

    for (const order of [qris, small, cash, online]) {
      assert.equal((await request("DELETE", `/api/order/${order.body.data.id}`, { as: "admin" })).status, 200);
    }
  });

  it("puts each sale's uang bersih into its sumber dana: cash to the kasir, QRIS and online to Rek. Penjualan", async () => {
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: category.id, name: "Paket Saldo Masuk", price: 294000 },
    });
    const menuItemId = menu.body.data.id;
    const sell = (price, overrides = {}) =>
      request("POST", "/api/order", {
        as: "cashier",
        body: {
          customerDetails: { name: "Saldo" },
          orderType: "Offline",
          orderStatus: "In Progress",
          bills: { total: price, tax: 0, totalWithTax: price },
          items: [{ id: `${category.id}-${menuItemId}`, sourceMenuItemId: menuItemId, name: "Paket Saldo Masuk", quantity: 1, pricePerQuantity: price, price }],
          paymentMethod: "QRIS",
          allowNegativeStock: true,
          ...overrides,
        },
      });
    const saldo = async () =>
      Object.fromEntries((await request("GET", "/api/payment-source", { as: "admin" })).body.data.map((row) => [row.name, row.balance]));
    const before = await saldo();
    const change = async () => {
      const now = await saldo();
      return Object.fromEntries(Object.keys(now).map((name) => [name, Math.round((now[name] - before[name]) * 100) / 100]));
    };

    const cash = await sell(46000, { paymentMethod: "Tunai" });
    const qris = await sell(294000);
    const online = await sell(232000, {
      orderType: "Online",
      orderPlatform: "ShopeeFood",
      platformTax: 106329,
      bills: { total: 232000, tax: 0, totalWithTax: 125671 },
      paymentMethod: "ShopeeFood",
    });
    for (const order of [cash, qris, online]) assert.equal(order.status, 201, JSON.stringify(order.body));
    // QRIS after its 0.7%, online after the platform's cut.
    assert.deepEqual(await change(), { "Kasir (Tunai)": 46000, "Rekening Penjualan": 291942 + 125671, Niskala: 0 });
    const [[{ lastId }]] = await db.query("SELECT COALESCE(MAX(id), 0) AS lastId FROM history_payment_source_mutations");
    const [[row]] = await db.query(
      "SELECT reference_type, direction, amount_in, note FROM history_payment_source_mutations WHERE order_id = ?",
      [qris.body.data.id]
    );
    assert.deepEqual([row.reference_type, row.direction, row.amount_in], ["order", "masuk", "291942.00"]);
    assert.equal(row.note, `Penjualan ${qris.body.data.orderId}`);

    // Konsumsi Crew brings nothing in.
    const crew = await sell(46000, { orderType: "Crew", paymentMethod: "Tunai" });
    assert.equal(crew.status, 201, JSON.stringify(crew.body));
    const [[{ crewRows }]] = await db.query(
      "SELECT COUNT(*) AS crewRows FROM history_payment_source_mutations WHERE order_id = ?",
      [crew.body.data.id]
    );
    assert.equal(Number(crewRows), 0);

    // Catering with a DP: the DP now, the rest when it comes in.
    const catering = await sell(294000, {
      paymentMethod: "Tunai",
      cateringDetails: { institution: "Kantor Saldo", paymentPlan: "DP", dp: 100000 },
    });
    assert.equal(catering.status, 201, JSON.stringify(catering.body));
    assert.equal((await change())["Kasir (Tunai)"], 146000);
    const paid = await request("PUT", `/api/order/${catering.body.data.id}/catering-payment`, { as: "cashier", body: { isPaid: true } });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal((await change())["Kasir (Tunai)"], 340000);

    // A deleted order takes its money back out; its rows stay in the Riwayat.
    for (const order of [cash, qris, online, crew, catering]) {
      assert.equal((await request("DELETE", `/api/order/${order.body.data.id}`, { as: "admin" })).status, 200);
    }
    assert.deepEqual(await change(), { "Kasir (Tunai)": 0, "Rekening Penjualan": 0, Niskala: 0 });
    const [removed] = await db.query(
      "SELECT note FROM history_payment_source_mutations WHERE reference_type = 'order' AND note LIKE ? AND id >= ? ORDER BY id",
      [`Penjualan ${qris.body.data.orderId}%`, Number(lastId) - 2]
    );
    assert.deepEqual(removed.map((mutation) => mutation.note), [
      `Penjualan ${qris.body.data.orderId}`,
      `Penjualan ${qris.body.data.orderId} dihapus`,
    ]);
  });

  it("keeps Dine In / Take Away and when the cup stickers were printed", async () => {
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: category.id, name: "Es Kopi Stiker", price: 18000 },
    });
    const menuItemId = menu.body.data.id;
    const orderBody = (overrides) => ({
      customerDetails: { name: "Stiker" },
      orderType: "Offline",
      orderStatus: "In Progress",
      bills: { total: 18000, tax: 0, totalWithTax: 18000 },
      items: [
        {
          id: `${category.id}-${menuItemId}`,
          sourceMenuItemId: menuItemId,
          name: "Es Kopi Stiker",
          quantity: 1,
          pricePerQuantity: 18000,
          price: 18000,
        },
      ],
      paymentMethod: "Cash",
      allowNegativeStock: true,
      ...overrides,
    });

    const refused = await request("POST", "/api/order", { as: "cashier", body: orderBody({ serviceType: "Delivery" }) });
    assert.equal(refused.status, 400);

    const order = await request("POST", "/api/order", { as: "cashier", body: orderBody({ serviceType: "Take Away" }) });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    assert.equal(order.body.data.serviceType, "Take Away");
    assert.equal(order.body.data.stickersPrintedAt, null);
    // An order from a frontend that does not ask keeps none.
    const unasked = await request("POST", "/api/order", { as: "cashier", body: orderBody() });
    assert.equal(unasked.body.data.serviceType, "");

    const id = order.body.data.id;
    const printed = await request("PATCH", `/api/order/${id}/stickers-printed`, { as: "cashier" });
    assert.equal(printed.status, 200, JSON.stringify(printed.body));
    assert.ok(printed.body.data.stickersPrintedAt);
    // A reprint keeps the first time.
    const [[first]] = await db.query("SELECT stickers_printed_at FROM orders WHERE id = ?", [id]);
    await db.query("UPDATE orders SET stickers_printed_at = '2026-12-01 08:00:00' WHERE id = ?", [id]);
    await request("PATCH", `/api/order/${id}/stickers-printed`, { as: "cashier" });
    const [[again]] = await db.query(
      "SELECT DATE_FORMAT(stickers_printed_at, '%Y-%m-%d %H:%i') AS at FROM orders WHERE id = ?",
      [id]
    );
    assert.ok(first.stickers_printed_at);
    assert.equal(again.at, "2026-12-01 08:00");
    assert.equal((await request("PATCH", "/api/order/999999/stickers-printed", { as: "cashier" })).status, 404);
    assert.equal((await request("PATCH", `/api/order/${id}/stickers-printed`)).status, 401);

    // The columns survive a restart.
    await restartServer();
    const reloaded = await request("GET", `/api/order/${id}`, { as: "cashier" });
    assert.equal(reloaded.body.data.serviceType, "Take Away");
    for (const orderId of [id, unasked.body.data.id]) {
      assert.equal((await request("DELETE", `/api/order/${orderId}`, { as: "admin" })).status, 200);
    }
  });

  it("lets an admin choose which categories get a cup sticker", async () => {
    const list = async () => (await request("GET", "/api/category?includeInactive=true", { as: "cashier" })).body.data;
    const before = await list();
    // Until it is set, drinks made at the bar get one.
    const byName = (categories, name) => categories.find((category) => category.name === name);
    const drink = before.find((category) => category.printSticker);
    assert.ok(drink, "a drink category gets a sticker by its name");

    const food = before.find((category) => !category.printSticker && !category.isBundle);
    assert.equal(
      (await request("PUT", "/api/category/sticker-categories", { as: "cashier", body: { categoryIds: [food.id] } })).status,
      403
    );
    assert.equal(
      (await request("PUT", "/api/category/sticker-categories", { as: "admin", body: { categoryIds: [999999] } })).status,
      400
    );
    assert.equal(
      (await request("PUT", "/api/category/sticker-categories", { as: "admin", body: { categoryIds: "1" } })).status,
      400
    );
    const saved = await request("PUT", "/api/category/sticker-categories", {
      as: "admin",
      body: { categoryIds: [food.id, food.id] },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(
      saved.body.data.filter((category) => category.printSticker).map((category) => category.id),
      [food.id]
    );
    assert.equal(byName(await list(), drink.name).printSticker, false);

    // Back to what it was for the tests after this one.
    await db.query("UPDATE categories SET print_sticker = NULL");
  });

  it("lets only an admin make, change and delete accounts, keeping one admin", async () => {
    const body = { name: "Kasir Baru", phone: "0813", email: "baru@regression.test", password: "secret-pass", role: "cashier" };
    // Nobody logged in, or a cashier, makes no account (anyone could make an admin).
    assert.equal((await request("POST", "/api/user/register", { body })).status, 403);
    assert.equal((await request("POST", "/api/user/register", { as: "cashier", body })).status, 403);
    const made = await request("POST", "/api/user/register", { as: "admin", body });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id = made.body.data.id;

    // An admin changes it, a new password included; a cashier cannot.
    const change = { name: "Kasir Pagi", phone: "0814", email: "pagi@regression.test", role: "cashier", password: "pagi-pass" };
    assert.equal((await request("PUT", `/api/user/${id}`, { as: "cashier", body: change })).status, 403);
    const changed = await request("PUT", `/api/user/${id}`, { as: "admin", body: change });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.deepEqual(
      [changed.body.data.name, changed.body.data.email, changed.body.data.role, changed.body.data.password],
      ["Kasir Pagi", "pagi@regression.test", "Cashier", undefined]
    );
    const login = await request("POST", "/api/user/login", { body: { email: "pagi@regression.test", password: "pagi-pass" } });
    assert.equal(login.status, 200);
    // The login cookie goes only with the POS's own (same-site) requests.
    assert.match(login.setCookie, /HttpOnly/i);
    assert.match(login.setCookie, /SameSite=Lax/i);
    const taken = await request("PUT", `/api/user/${id}`, {
      as: "admin",
      body: { ...change, email: "cashier@regression.test", password: "" },
    });
    assert.deepEqual([taken.status, taken.body.message], [400, "Email sudah dipakai akun lain."]);

    // The only admin stays an admin and cannot delete their own account.
    const [[admin]] = await db.query("SELECT id FROM users WHERE email = 'admin@regression.test'");
    const demote = await request("PUT", `/api/user/${admin.id}`, {
      as: "admin",
      body: { name: "admin", phone: "1", email: "admin@regression.test", role: "cashier" },
    });
    assert.deepEqual([demote.status, demote.body.message], [400, "Minimal harus ada 1 admin."]);
    const self = await request("DELETE", `/api/user/${admin.id}`, { as: "admin" });
    assert.deepEqual([self.status, self.body.message], [400, "Tidak bisa menghapus akun sendiri."]);

    assert.equal((await request("DELETE", `/api/user/${id}`, { as: "cashier" })).status, 403);
    assert.equal((await request("DELETE", `/api/user/${id}`, { as: "admin" })).status, 200);
    const [[gone]] = await db.query("SELECT COUNT(*) AS total FROM users WHERE id = ?", [id]);
    assert.equal(gone.total, 0);
  });

  it("lists the History of Belanja to admins: lines made, changed and deleted, newest first", async () => {
    const made = await request("POST", "/api/shopping/purchases", {
      as: "admin",
      body: {
        requestId: "log-purchase-000001",
        date: "2026-10-04",
        suplierName: "Toko Log",
        paymentMethod: "Cash",
        // Tomat, and 10 more lines: more than a page of History.
        items: [
          { itemName: "Tomat Log", quantity: 500, unit: "gr", unitPrice: 20 },
          ...Array.from({ length: 10 }, (_, index) => ({ itemName: `Bumbu Log ${index + 1}`, quantity: 10, unit: "gr", unitPrice: 5 })),
        ],
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const notas = await request("GET", "/api/shopping/purchases/notas?search=Tomat%20Log", { as: "admin" });
    const line = notas.body.data.notas[0].items.find((item) => item.itemName === "Tomat Log");
    const deleted = await request("DELETE", `/api/shopping/purchase-items/${line.id}`, { as: "admin" });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));

    assert.equal((await request("GET", "/api/shopping/activity-logs", { as: "cashier" })).status, 403);
    const logsOf = (query) => request("GET", `/api/shopping/activity-logs?${query}`, { as: "admin" });
    const logs = await logsOf("search=Tomat%20Log");
    assert.equal(logs.status, 200, JSON.stringify(logs.body));
    // The deleted line keeps its log, with its toko; newest first.
    assert.deepEqual(
      logs.body.data.logs.map(({ kind, action, supplierName }) => [kind, action, supplierName]),
      [
        ["Bahan Baku", "delete", "Toko Log"],
        ["Bahan Baku", "create", "Toko Log"],
      ]
    );
    assert.equal(logs.body.data.total, 2);
    assert.ok(logs.body.data.logs.every((log) => log.userName && log.createdAt));
    // Filtered by action, and by toko.
    assert.deepEqual((await logsOf("action=delete&search=Tomat")).body.data.logs.map((log) => log.itemName), ["Tomat Log"]);
    // Toko Log: its 11 lines made and Tomat deleted.
    assert.equal((await logsOf("search=Toko%20Log")).body.data.total, 12);
    // A period of days (Jakarta): today has them, another day none.
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
    assert.equal((await logsOf(`search=Toko%20Log&from=${today}&to=${today}`)).body.data.total, 12);
    assert.equal((await logsOf("search=Toko%20Log&from=2000-01-01&to=2000-01-31")).body.data.total, 0);

    // 10 a page, newest first across pages.
    const first = (await logsOf("page=1")).body.data;
    const second = (await logsOf("page=2")).body.data;
    assert.equal(first.logs.length, Math.min(first.total, 10));
    assert.equal(second.page, 2);
    assert.ok(first.total > 10, `enough logs for two pages: ${first.total}`);
    assert.ok(new Date(first.logs[9].createdAt) >= new Date(second.logs[0].createdAt));
    assert.equal(new Set([...first.logs, ...second.logs].map((log) => log.id)).size, first.logs.length + second.logs.length);
  });

  it("opens Pengeluaran and the sumber pembayaran to admins only, the merk of Stok Bahan to kasir too", async () => {
    const statusOf = async (method, path, as, body) => (await request(method, path, { as, body })).status;
    for (const path of [
      "/api/shopping/belanja-notas",
      "/api/shopping/purchases",
      "/api/shopping/purchases/notas",
      "/api/shopping/purchases/drafts",
      "/api/shopping/supply-purchases/notas",
      "/api/shopping/summary",
      "/api/shopping/suppliers",
      "/api/payment-source",
    ]) {
      assert.equal(await statusOf("GET", path, "cashier"), 403, path);
      assert.equal(await statusOf("GET", path, "admin"), 200, path);
    }
    assert.equal(await statusOf("POST", "/api/shopping/purchases", "cashier", { status: "draft" }), 403);
    assert.equal(await statusOf("PATCH", "/api/shopping/belanja-notas/raw/1", "cashier", { date: "2026-10-01" }), 403);
    assert.equal(await statusOf("DELETE", "/api/shopping/belanja-notas/raw/1", "cashier"), 403);
    // What kasir do open: Stok Bahan and Rekap.
    for (const path of ["/api/shopping/merks", "/api/stock-item", "/api/recap/daily", "/api/order"]) {
      assert.equal(await statusOf("GET", path, "cashier"), 200, path);
    }
  });

  it("corrects the tanggal of a posted nota and deletes it, with both kept in the History of Belanja", async () => {
    const made = await request("POST", "/api/shopping/purchases", {
      as: "admin",
      body: {
        requestId: "koreksi-nota-000001",
        date: "2026-10-18",
        suplierName: "Toko Koreksi",
        paymentMethod: "Cash",
        items: [{ itemName: "Daun Koreksi", quantity: 25, unit: "gr", unitPrice: 100 }],
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const { id } = made.body.data;
    const notas = async () =>
      (await request("GET", "/api/shopping/belanja-notas?search=Toko%20Koreksi", { as: "admin" })).body.data;
    const stockOf = async () => {
      const [[row]] = await db.query("SELECT stock FROM stock_raw_items WHERE name = 'Daun Koreksi'");
      return Number(row.stock);
    };
    assert.equal(await stockOf(), 25);

    const path = `/api/shopping/belanja-notas/raw/${id}`;
    const corrected = await request("PATCH", path, { as: "admin", body: { date: "2026-10-17" } });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    assert.equal((await notas()).struks[0].date, "2026-10-17");
    assert.equal((await request("PATCH", path, { as: "admin", body: {} })).status, 400);
    assert.equal((await request("PATCH", `/api/shopping/belanja-notas/lain/${id}`, { as: "admin", body: { date: "2026-10-17" } })).status, 404);

    const removed = await request("DELETE", `${path}?struk=1`, { as: "admin" });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(removed.body.data.notas, [{ kind: "raw", id, total: 2500 }]);
    assert.equal((await notas()).total, 0);
    assert.equal(await stockOf(), 0);
    assert.equal((await request("DELETE", path, { as: "admin" })).status, 404);

    const logs = (await request("GET", "/api/shopping/activity-logs", { as: "admin" })).body.data.logs.slice(0, 2);
    assert.deepEqual(
      logs.map((log) => [log.action, log.itemName, log.supplierName]),
      [
        ["delete", "Daun Koreksi", "Toko Koreksi"],
        ["edit", `Nota #${id}`, "Toko Koreksi"],
      ]
    );
    assert.deepEqual([logs[1].oldData.nota.date, logs[1].newData.nota.date], ["2026-10-18", "2026-10-17"]);
  });

  it("changes the kategori of a barang Lainnya from Ubah Nota, for admins only", async () => {
    const made = await request("POST", "/api/shopping/supply-purchases", {
      as: "admin",
      body: {
        requestId: "ubah-kategori-0001",
        date: "2026-10-19",
        suplierName: "Toko Ubah Kategori",
        paymentMethod: "Cash",
        items: [{ itemName: "Keset Ubah", category: "Perlengkapan", quantity: 2, unitPrice: 15000 }],
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const path = `/api/shopping/belanja-notas/supply/${made.body.data.id}`;
    const lineOf = async () =>
      (await request("GET", "/api/shopping/belanja-notas?search=Toko%20Ubah%20Kategori", { as: "admin" })).body.data.struks[0].parts[0].items[0];
    const { id } = await lineOf();
    const body = { categories: [{ id, category: "Operasional" }] };
    assert.equal((await request("PATCH", path, { as: "cashier", body })).status, 403);
    assert.equal((await lineOf()).category, "Perlengkapan");
    const changed = await request("PATCH", path, { as: "admin", body });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal((await lineOf()).category, "Operasional");
    assert.equal((await request("PATCH", path, { as: "admin", body: { categories: [{ id, category: "Bahan Baku" }] } })).status, 400);

    const [log] = (await request("GET", "/api/shopping/activity-logs?search=Keset%20Ubah", { as: "admin" })).body.data.logs;
    assert.deepEqual(
      [log.action, log.itemName, log.kind, log.oldData.category, log.newData.category],
      ["edit", "Keset Ubah", "Operasional", "Perlengkapan", "Operasional"]
    );

    // A line kept as a record has no barang: its kategori is read from the log.
    await db.query("UPDATE history_stock_supply_purchase_items SET supply_item_id = NULL WHERE id = ?", [id]);
    assert.equal((await request("PATCH", path, { as: "admin", body: { categories: [{ id, category: "Promosi" }] } })).status, 200);
    assert.equal((await lineOf()).category, "Promosi");
    const [record] = (await request("GET", "/api/shopping/activity-logs?search=Keset%20Ubah", { as: "admin" })).body.data.logs;
    assert.deepEqual([record.kind, record.newData.category], ["Promosi", "Promosi"]);
  });

  it("keeps Socket.IO off while Pusher carries realtime, answering old pages at once", async () => {
    const polling = await fetch(`${server.baseUrl}/socket.io/?EIO=4&transport=polling`);
    assert.equal(polling.status, 410);
  });

  it("keeps a menu's optional description, trimmed, through an edit that does not send it", async () => {
    const category = (await request("POST", "/api/category", { as: "admin", body: { name: "Deskripsi Cat", icon: "x" } })).body.data;
    const base = { categoryId: category.id, name: "Kopi Deskripsi", price: 18000 };
    const created = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { ...base, description: "  Espresso dengan susu segar.  " },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.data.id;
    assert.equal(created.body.data.description, "Espresso dengan susu segar.");

    const kept = await request("PUT", `/api/menu-item/${id}`, { as: "admin", body: { ...base, price: 19000 } });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.equal(kept.body.data.description, "Espresso dengan susu segar.");

    const cleared = await request("PUT", `/api/menu-item/${id}`, { as: "admin", body: { ...base, description: "   " } });
    assert.equal(cleared.body.data.description, null);

    const tooLong = await request("PUT", `/api/menu-item/${id}`, {
      as: "admin",
      body: { ...base, description: "a".repeat(1001) },
    });
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.body.message, "Deskripsi maksimal 1000 karakter.");

    const plain = await request("POST", "/api/menu-item", { as: "admin", body: { ...base, name: "Kopi Tanpa Deskripsi" } });
    assert.equal(plain.body.data.description, null);
  });

  it("gives any website the best-selling menus of a section, without login, crew meals left out", async () => {
    const [drinkRows] = await db.query(
      `SELECT mi.id, mi.name FROM menu_items mi
       JOIN categories c ON c.id = mi.category_id
       WHERE mi.is_available = TRUE AND c.is_active = TRUE AND c.name LIKE '%Coffee%'
         AND c.name NOT LIKE '%Non%' AND c.name NOT LIKE '%Hot%'
       ORDER BY mi.id`
    );
    const drinks = [...new Map(drinkRows.map((row) => [row.name, row])).values()].slice(0, 3);
    assert.equal(drinks.length, 3);
    const [first, second, crewFavourite] = drinks;

    const addOrder = async (code, orderType, lines) => {
      const [result] = await db.query(
        `INSERT INTO orders (order_code, customer_name, order_type, order_status, subtotal, qris_fee, net_total)
         VALUES (?, 'Uji', ?, 'Completed', 0, 0, 0)`,
        [code, orderType]
      );
      for (const [drink, quantity] of lines) {
        await db.query(
          `INSERT INTO order_items (order_id, menu_item_id, name, quantity, price_per_quantity, price)
           VALUES (?, ?, ?, ?, 0, 0)`,
          [result.insertId, drink.id, drink.name, quantity]
        );
      }
      return result.insertId;
    };
    const orderIds = [
      await addOrder("BEST-DRINK-1", "Offline", [[first, 5000], [second, 4000]]),
      await addOrder("BEST-DRINK-2", "Crew", [[crewFavourite, 99999]]),
    ];

    try {
      const response = await fetch(`${server.baseUrl}/api/public/menus/coffee`, {
        headers: { Origin: "https://coffeeniskala.com" },
      });
      const body = await response.json();

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("access-control-allow-origin"), "*");
      assert.equal(body.data.slug, "coffee");
      // Always the top 5.
      assert.equal(body.data.menus.length, 5);
      assert.deepEqual(
        body.data.menus.slice(0, 2).map((drink) => [drink.rank, drink.name]),
        [[1, first.name], [2, second.name]]
      );
      assert.deepEqual(Object.keys(body.data.menus[0]).sort(), ["description", "id", "name", "price", "rank"]);

      // No parameters: limit and days (retired) change nothing.
      for (const query of ["?limit=2&days=1", "?limit=0"]) {
        const withQuery = await fetch(`${server.baseUrl}/api/public/menus/coffee${query}`);
        assert.equal(withQuery.status, 200, query);
        assert.deepEqual(await withQuery.json(), body, query);
      }
      assert.equal((await fetch(`${server.baseUrl}/api/public/menus/teh`)).status, 404);
      // Retired: the drinks list and all sections at once.
      for (const path of ["/api/public/best-drinks", "/api/public/menus"]) {
        const retired = await fetch(`${server.baseUrl}${path}`);
        assert.equal(retired.status, 404, path);
        assert.equal((await retired.json()).message, "Endpoint tidak ditemukan.");
      }
    } finally {
      await db.query("DELETE FROM orders WHERE id IN (?)", [orderIds]);
    }
  });

  it("holds back an account's logins after 10 wrong passwords, and only those", async () => {
    const email = "tebak@regression.test";
    await request("POST", "/api/user/register", {
      as: "admin",
      body: { name: "tebak", phone: "1", email, password: "secret-pass", role: "cashier" },
    });
    const login = (password) => request("POST", "/api/user/login", { body: { email, password } });

    // Right passwords do not count.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal((await login("secret-pass")).status, 200);
    }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      assert.notEqual((await login("salah")).status, 429);
    }
    const held = await login("secret-pass");
    assert.equal(held.status, 429);
    assert.match(held.body.message, /^Terlalu banyak percobaan login gagal\. Coba lagi dalam 15 menit\.$/);

    // Other accounts log in as usual.
    const other = await request("POST", "/api/user/login", {
      body: { email: "cashier@regression.test", password: "secret-pass" },
    });
    assert.equal(other.status, 200);
  });

  it("holds back a device that loops on the API, each device on its own", async () => {
    const fromDevice = (ip) =>
      fetch(`${server.baseUrl}/api/realtime/config`, { headers: { "X-Forwarded-For": ip } });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      assert.equal((await fromDevice("203.0.113.9")).status, 200);
    }
    const held = await fromDevice("203.0.113.9");
    assert.equal(held.status, 429);
    assert.ok(Number(held.headers.get("retry-after")) > 0);
    // The address the web server wrote (the last one) counts, not one a client sends.
    assert.equal((await fromDevice("203.0.113.9, 198.51.100.7")).status, 200);
    assert.equal((await fromDevice("198.51.100.8")).status, 200);
  });

  it("keeps the saldo online masuk of a daily recap and counts it in the cash difference", async () => {
    // Omzet 500.000: 300.000 tunai, 100.000 QRIS, 76.000 from the platforms (after their fee).
    const daily = await request("POST", "/api/recap/daily", {
      as: "admin",
      body: {
        recapDate: "2026-01-03",
        offlineRevenue: 400000,
        onlineRevenue: 100000,
        cashIn: 300000,
        qrisIn: 100000,
        onlineIn: 76000,
      },
    });
    assert.equal(daily.status, 201, JSON.stringify(daily.body));
    assert.deepEqual(
      [daily.body.data.onlineIn, daily.body.data.transferIn, daily.body.data.cashDifference],
      [76000, 0, -24000]
    );

    // A payout that arrives later is added to that day.
    const added = await request("PATCH", `/api/recap/daily/${daily.body.data.id}/cash`, {
      as: "admin",
      body: { method: "online", amount: 24000, note: "pencairan GoFood" },
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.deepEqual([added.body.data.onlineIn, added.body.data.cashDifference], [100000, 0]);
    assert.match(added.body.data.note, /Tambah kas Saldo online Rp 24000: pencairan GoFood/);
  });

  it("stores a kasir's menu photo but nothing uploaded without a login", async () => {
    const photo = (name) => {
      const form = new FormData();
      form.append("image", new Blob([TINY_PNG], { type: "image/png" }), name);
      return form;
    };
    const before = new Set(fs.readdirSync(UPLOAD_DIR));
    const anonymous = await request("POST", "/api/menu-item/upload-image", { body: photo("anon.png") });
    const afterAnonymous = fs.readdirSync(UPLOAD_DIR).filter((file) => !before.has(file));
    const kasir = await request("POST", "/api/menu-item/upload-image", { as: "cashier", body: photo("kasir.png") });
    const added = fs.readdirSync(UPLOAD_DIR).filter((file) => !before.has(file));
    added.forEach((file) => fs.unlinkSync(path.join(UPLOAD_DIR, file)));

    assert.equal(anonymous.status, 401);
    assert.deepEqual(afterAnonymous, []);
    assert.equal(kasir.status, 201);
    assert.match(kasir.body.data.imagePath, /^\/uploads\/menu\/\d+-kasir\.png$/);
    assert.equal(added.length, 1);
  });

  it("lets kasir add menus, promos and categories, while changes stay with admins", async () => {
    const categoryOf = async (body) => {
      const created = await request("POST", "/api/category", { as: "cashier", body });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body.data;
    };
    const minuman = await categoryOf({ name: "Minuman Kasir", icon: "🥤" });
    const promo = await categoryOf({ name: "Promo Kasir", icon: "🏷️", isBundle: true });
    assert.equal((await request("PUT", `/api/category/${minuman.id}`, { as: "cashier", body: { name: "Ganti" } })).status, 403);
    assert.equal((await request("DELETE", `/api/category/${minuman.id}`, { as: "cashier" })).status, 403);

    const added = await request("POST", "/api/menu-item", {
      as: "cashier",
      body: { categoryId: minuman.id, name: "Es Teh Kasir", price: 8000, hppCost: 1000, isAvailable: false },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    // Menu → Menu Items shows kasir the unavailable menus too.
    const listed = await request("GET", "/api/menu-item?includeUnavailable=true", { as: "cashier" });
    assert.ok(listed.body.data.some((item) => item.id === added.body.data.id));

    const promoAdded = await request("POST", "/api/menu-item", {
      as: "cashier",
      body: { categoryId: promo.id, name: "Paket Kasir", price: 10000, bundleItems: [{ menuItemId: added.body.data.id, quantity: 1 }] },
    });
    assert.equal(promoAdded.status, 201, JSON.stringify(promoAdded.body));
    const promoId = promoAdded.body.data.id;
    // A promo's Riwayat (who bought it) opens for kasir; its switch does not.
    assert.equal((await request("GET", `/api/menu-item/${promoId}/sales`, { as: "cashier" })).status, 200);
    const switched = await request("PATCH", `/api/menu-item/${promoId}/availability`, {
      as: "cashier",
      body: { isAvailable: false },
    });
    assert.equal(switched.status, 403);

    const changed = await request("PUT", `/api/menu-item/${added.body.data.id}`, { as: "cashier", body: { name: "Ganti" } });
    assert.equal(changed.status, 403);
    const removed = await request("DELETE", `/api/menu-item/${added.body.data.id}`, { as: "cashier" });
    assert.equal(removed.status, 403);
    assert.equal((await request("DELETE", `/api/menu-item/${promoId}`, { as: "admin" })).status, 200);
    assert.equal((await request("DELETE", `/api/menu-item/${added.body.data.id}`, { as: "admin" })).status, 200);
  });

  it("keeps non-seed stock items active and fills missing order codes across a restart", async () => {
    const created = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Barang Admin", category: "Umum", unit: "pcs", stock: 5 },
    });
    assert.equal(created.status, 201);

    // One order already has a monthly code, a later one in the same month has none.
    const insertOrder = (code, date) =>
      db.query(
        `INSERT INTO orders (order_code, customer_name, order_status, order_date, subtotal, qris_fee, net_total)
         VALUES (?, 'Lama', 'Completed', ?, 1000, 0, 1000)`,
        [code, date]
      );
    await insertOrder("2601-0001", "2026-01-05 10:00:00");
    await insertOrder(null, "2026-01-06 10:00:00");

    await restartServer();

    const stock = await request("GET", "/api/stock-item", { as: "admin" });
    assert.ok(
      stock.body.data.some((item) => item.name === "Barang Admin"),
      "admin-created stock item must survive a restart"
    );

    const [codes] = await db.query(
      "SELECT order_code FROM orders WHERE customer_name = 'Lama' ORDER BY order_date"
    );
    assert.deepEqual(codes.map((row) => row.order_code), ["2601-0001", "2601-0002"]);
  });

  it("keeps a deleted default category and an edited default bahan as the admin left them across a restart", async () => {
    const [[addOns]] = await db.query("SELECT * FROM categories WHERE name = 'Add Ons'");
    const [[espresso]] = await db.query("SELECT is_active FROM stock_raw_items WHERE name = 'ESPRESSO'");
    const [[cup]] = await db.query("SELECT category, minimum_stock FROM stock_raw_items WHERE name = 'CUP'");
    const removed = await request("DELETE", `/api/category/${addOns.id}`, { as: "admin" });
    assert.equal(removed.status, 200);
    await db.query("UPDATE stock_raw_items SET is_active = FALSE WHERE name = 'ESPRESSO'");
    await db.query("UPDATE stock_raw_items SET category = 'Kemasan', minimum_stock = 25 WHERE name = 'CUP'");

    await restartServer();

    const [categories] = await db.query("SELECT name FROM categories WHERE name = 'Add Ons'");
    assert.deepEqual(categories, [], "a deleted default category must not come back");
    const [[hidden]] = await db.query("SELECT is_active FROM stock_raw_items WHERE name = 'ESPRESSO'");
    assert.equal(Number(hidden.is_active), 0);
    const [[edited]] = await db.query("SELECT category, minimum_stock FROM stock_raw_items WHERE name = 'CUP'");
    assert.deepEqual([edited.category, Number(edited.minimum_stock)], ["Kemasan", 25]);

    // Kategori Lain-lain of barang Lainnya is now Operasional, and stays so.
    const [legacy] = await db.query(
      "INSERT INTO stock_supply_items (name, category, unit, stock, minimum_stock) VALUES ('Sapu Lama', 'Lain-lain', '', 0, 0)"
    );
    await restartServer();
    const [[renamed]] = await db.query("SELECT category FROM stock_supply_items WHERE id = ?", [legacy.insertId]);
    assert.equal(renamed.category, "Operasional");
    await restartServer();
    const [[kept]] = await db.query("SELECT category FROM stock_supply_items WHERE id = ?", [legacy.insertId]);
    assert.equal(kept.category, "Operasional", "a restart must not turn Operasional into Perlengkapan");
    await db.query("DELETE FROM stock_supply_items WHERE id = ?", [legacy.insertId]);

    // Put them back for the tests after this one.
    await db.query("INSERT INTO categories SET ?", [addOns]);
    await db.query("UPDATE stock_raw_items SET is_active = ? WHERE name = 'ESPRESSO'", [espresso.is_active]);
    await db.query("UPDATE stock_raw_items SET category = ?, minimum_stock = ? WHERE name = 'CUP'", [cup.category, cup.minimum_stock]);
  });

  it("rescales recipe quantities when a stock item switches to a convertible unit", async () => {
    const stock = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Gula Resep", category: "Bahan", unit: "gr", stock: 1000 },
    });
    const stockItemId = stock.body.data.id;
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: {
        categoryId: category.id,
        name: "Teh Manis Resep",
        price: 5000,
        ingredients: [{ stockItemId, quantity: 15 }],
      },
    });
    assert.equal(menu.status, 201);

    const updateUnit = (unit) =>
      request("PUT", `/api/stock-item/${stockItemId}`, {
        as: "admin",
        body: { name: "Gula Resep", category: "Bahan", unit, stock: 1 },
      });
    const recipeQuantity = async () => {
      const [[row]] = await db.query(
        "SELECT quantity FROM menu_item_recipes WHERE stock_item_id = ?",
        [stockItemId]
      );
      return Number(row.quantity);
    };

    await updateUnit("kg");
    assert.equal(await recipeQuantity(), 0.015);
    await updateUnit("pcs");
    assert.equal(await recipeQuantity(), 0.015, "incompatible units leave the recipe as is");
  });

  it("keeps recipe cost and menu HPP in step with the stock average cost", async () => {
    const stock = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Kopi Biaya", category: "Bahan", unit: "gr", stock: 1000 },
    });
    const stockItemId = stock.body.data.id;
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: {
        categoryId: category.id,
        name: "Kopi Biaya",
        price: 20000,
        hppCost: 5000,
        ingredients: [{ stockItemId, quantity: 8 }],
      },
    });
    assert.equal(menu.body.data.hppCost, 5000, "without purchase prices the manual HPP stays");

    await request("PATCH", `/api/stock-item/${stockItemId}/cogs`, {
      as: "admin",
      body: { averageCost: 205 },
    });

    const [[recipe]] = await db.query("SELECT cost FROM menu_item_recipes WHERE stock_item_id = ?", [stockItemId]);
    assert.equal(recipe.cost, 1640);
    const [[price]] = await db.query(
      "SELECT hpp_cost, gross_profit FROM menu_item_prices WHERE menu_item_id = ?",
      [menu.body.data.id]
    );
    assert.deepEqual([Number(price.hpp_cost), Number(price.gross_profit)], [1640, 18360]);
  });

  it("freezes the per-ingredient HPP of sold items when costs change later", async () => {
    const stock = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Susu Snapshot", category: "Bahan", unit: "ml", stock: 10000 },
    });
    const stockItemId = stock.body.data.id;
    await request("PATCH", `/api/stock-item/${stockItemId}/cogs`, {
      as: "admin",
      body: { averageCost: 20 },
    });
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: {
        categoryId: category.id,
        name: "Latte Snapshot",
        price: 18000,
        ingredients: [{ stockItemId, quantity: 100 }],
      },
    });
    const menuItemId = menu.body.data.id;

    const order = await request("POST", "/api/order", {
      as: "cashier",
      body: {
        customerDetails: { name: "Snapshot" },
        orderType: "Offline",
        orderStatus: "In Progress",
        bills: { total: 36000, tax: 0, totalWithTax: 36000 },
        items: [{
          id: `${category.id}-${menuItemId}`,
          sourceMenuItemId: menuItemId,
          name: "Latte Snapshot",
          quantity: 2,
          pricePerQuantity: 18000,
          price: 36000,
        }],
        paymentMethod: "Cash",
      },
    });
    assert.equal(order.status, 201);

    const soldCosts = async () => {
      const [rows] = await db.query(
        `SELECT oi.hpp_cost, c.stock_item_name, c.quantity, c.unit, c.unit_cost, c.cost
         FROM order_item_costs c
         JOIN order_items oi ON oi.id = c.order_item_id
         WHERE oi.order_id = ?`,
        [order.body.data.id]
      );
      return rows.map((row) => ({ ...row, hpp_cost: Number(row.hpp_cost) }));
    };
    const atSale = [{
      hpp_cost: 2000, stock_item_name: "Susu Snapshot", quantity: 100, unit: "ml", unit_cost: 20, cost: 2000,
    }];
    assert.deepEqual(await soldCosts(), atSale);

    // The milk price rises: the recipe follows, the sold item does not.
    await request("PATCH", `/api/stock-item/${stockItemId}/cogs`, {
      as: "admin",
      body: { averageCost: 25 },
    });
    const [[recipe]] = await db.query("SELECT cost FROM menu_item_recipes WHERE menu_item_id = ?", [menuItemId]);
    assert.equal(recipe.cost, 2500);
    assert.deepEqual(await soldCosts(), atSale);

    // The Rekap shows the same rincian: per portion, and for both portions sold.
    const [[sold]] = await db.query("SELECT id FROM order_items WHERE order_id = ?", [order.body.data.id]);
    for (const as of ["admin", "cashier"]) {
      const rincian = await request("GET", `/api/order/items/${sold.id}/costs`, { as });
      assert.equal(rincian.status, 200, JSON.stringify(rincian.body));
      const { lines, ...item } = rincian.body.data;
      assert.deepEqual(
        { name: item.name, quantity: item.quantity, hppCost: item.hppCost, totalCost: item.totalCost, hppStatus: item.hppStatus },
        { name: "Latte Snapshot", quantity: 2, hppCost: 2000, totalCost: 4000, hppStatus: "closed" }
      );
      assert.deepEqual(
        lines.map(({ name, hppType, quantity, unit, unitCost, cost, totalQuantity, totalCost }) => ({
          name, hppType, quantity, unit, unitCost, cost, totalQuantity, totalCost,
        })),
        [{ name: "Susu Snapshot", hppType: "standar", quantity: 100, unit: "ml", unitCost: 20, cost: 2000, totalQuantity: 200, totalCost: 4000 }]
      );
    }
    assert.equal((await request("GET", "/api/order/items/999999/costs", { as: "admin" })).status, 404);
    assert.equal((await request("GET", "/api/order/items/abc/costs", { as: "admin" })).status, 404);
  });

  it("sells a promo package as the recipes of its menus", async () => {
    // A Kategori Promo keeps its flag until it is changed.
    const promo = await request("POST", "/api/category", {
      as: "admin",
      body: { name: "Promo Paket", icon: "🏷️", isBundle: true },
    });
    assert.equal(promo.status, 201, JSON.stringify(promo.body));
    assert.equal(promo.body.data.isBundle, true);
    const renamed = await request("PUT", `/api/category/${promo.body.data.id}`, {
      as: "admin",
      body: { name: "Promo Paket", icon: "🏷️", isActive: true },
    });
    assert.equal(renamed.body.data.isBundle, true);
    const plainCategory = await request("POST", "/api/category", {
      as: "admin",
      body: { name: "Roti Paket Cat", icon: "🥐" },
    });
    assert.equal(plainCategory.body.data.isBundle, false);
    const [[coffee]] = await db.query("SELECT id FROM categories WHERE is_bundle = FALSE ORDER BY id LIMIT 1");

    const stockOf = async (name, unit, stock, averageCost) => {
      const created = await request("POST", "/api/stock-item", {
        as: "admin",
        body: { name, category: "Bahan", unit, stock },
      });
      await request("PATCH", `/api/stock-item/${created.body.data.id}/cogs`, { as: "admin", body: { averageCost } });
      return created.body.data.id;
    };
    const espresso = await stockOf("Espresso Paket", "gr", 1000, 100);
    const roti = await stockOf("Roti Paket", "pcs", 10, 5000);
    const menuOf = async (body) => {
      const created = await request("POST", "/api/menu-item", { as: "admin", body });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body.data;
    };
    const kopi = await menuOf({
      categoryId: coffee.id, name: "Kopi Paket", price: 15000, ingredients: [{ stockItemId: espresso, quantity: 10 }],
    });
    const rotiIsi = await menuOf({
      categoryId: plainCategory.body.data.id, name: "Roti Isi Paket", price: 12000, ingredients: [{ stockItemId: roti, quantity: 1 }],
    });
    // No recipe: priced by its stored HPP.
    const air = await menuOf({ categoryId: coffee.id, name: "Air Paket", price: 5000, hppCost: 2000 });
    assert.equal(kopi.hppCost, 1000);
    assert.equal(air.hppCost, 2000);

    const bundleBody = (bundleItems, extra = {}) => ({
      categoryId: promo.body.data.id,
      name: "Paket Hemat",
      price: 30000,
      grossProfit: 21000,
      bundleItems,
      ...extra,
    });
    const empty = await request("POST", "/api/menu-item", { as: "admin", body: bundleBody([]) });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.message, "Paket minimal berisi 1 menu.");
    // One menu is enough (e.g. a free coffee for a review).
    const single = await menuOf(bundleBody([{ menuItemId: kopi.id, quantity: 1 }], { name: "Paket Satu" }));
    assert.deepEqual(single.bundleItems.map((line) => [line.menuItemId, line.quantity]), [[kopi.id, 1]]);
    assert.equal((await request("DELETE", `/api/menu-item/${single.id}`, { as: "admin" })).status, 200);

    // Bahan sent with a package are not kept: its menus carry the recipes.
    const paket = await menuOf(
      bundleBody(
        [
          { menuItemId: kopi.id, quantity: 2 },
          { menuItemId: rotiIsi.id, quantity: 1 },
          { menuItemId: air.id, quantity: 1 },
        ],
        { ingredients: [{ stockItemId: espresso, quantity: 5 }] }
      )
    );
    assert.equal(paket.isBundle, true);
    assert.deepEqual(paket.ingredients, []);
    assert.deepEqual(
      paket.bundleItems.map(({ menuItemId, name, quantity, price, hppCost }) => ({ menuItemId, name, quantity, price, hppCost })),
      [
        { menuItemId: kopi.id, name: "Kopi Paket", quantity: 2, price: 15000, hppCost: 1000 },
        { menuItemId: rotiIsi.id, name: "Roti Isi Paket", quantity: 1, price: 12000, hppCost: 5000 },
        { menuItemId: air.id, name: "Air Paket", quantity: 1, price: 5000, hppCost: 2000 },
      ]
    );
    // No HPP of its own (each sale counts its menus); the profit is entered by hand.
    assert.deepEqual([paket.hppCost, paket.grossProfit], [0, 21000]);

    const nested = await request("POST", "/api/menu-item", {
      as: "admin",
      body: bundleBody([{ menuItemId: paket.id, quantity: 1 }, { menuItemId: kopi.id, quantity: 1 }], { name: "Paket Ganda" }),
    });
    assert.equal(nested.status, 400);
    assert.equal(nested.body.message, "Paket tidak bisa berisi paket lain: Paket Hemat.");

    // Two packages: the bahan of every menu leave the stock.
    const order = await request("POST", "/api/order", {
      as: "cashier",
      body: {
        customerDetails: { name: "Paket" },
        orderType: "Offline",
        orderStatus: "In Progress",
        bills: { total: 60000, tax: 0, totalWithTax: 60000 },
        items: [{
          id: `${promo.body.data.id}-${paket.id}`,
          sourceMenuItemId: paket.id,
          name: "Paket Hemat",
          quantity: 2,
          pricePerQuantity: 30000,
          price: 60000,
        }],
        paymentMethod: "Cash",
      },
    });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    const stocks = async () => {
      const [rows] = await db.query("SELECT id, stock FROM stock_raw_items WHERE id IN (?) ORDER BY id", [[espresso, roti]]);
      return rows.map((row) => Number(row.stock));
    };
    assert.deepEqual(await stocks(), [960, 8]);

    const [[sold]] = await db.query("SELECT id, hpp_cost FROM order_items WHERE order_id = ?", [order.body.data.id]);
    assert.equal(Number(sold.hpp_cost), 9000);
    const [lines] = await db.query(
      "SELECT stock_item_name AS name, quantity, unit, unit_cost, cost FROM order_item_costs WHERE order_item_id = ? ORDER BY id",
      [sold.id]
    );
    assert.deepEqual(
      lines.map(({ name, quantity, unit, unit_cost, cost }) => ({ name, quantity: Number(quantity), unit, unitCost: unit_cost, cost })),
      [
        { name: "Espresso Paket", quantity: 20, unit: "gr", unitCost: 100, cost: 2000 },
        { name: "Roti Paket", quantity: 1, unit: "pcs", unitCost: 5000, cost: 5000 },
        { name: "Air Paket", quantity: 1, unit: "porsi", unitCost: 2000, cost: 2000 },
      ]
    );

    // A menu inside a package (or its category) cannot be deleted.
    const deleteKopi = await request("DELETE", `/api/menu-item/${kopi.id}`, { as: "admin" });
    assert.equal(deleteKopi.status, 409);
    assert.equal(deleteKopi.body.message, "Menu ini dipakai di paket Paket Hemat. Hapus dari paket dulu.");
    const deleteCategory = await request("DELETE", `/api/category/${plainCategory.body.data.id}`, { as: "admin" });
    assert.equal(deleteCategory.status, 409);
    assert.equal(deleteCategory.body.message, "Menu di category ini dipakai di paket Paket Hemat. Hapus dari paket dulu.");

    // Cost changes of its menus' bahan leave the package's own figures alone.
    await request("PATCH", `/api/stock-item/${espresso}/cogs`, { as: "admin", body: { averageCost: 200 } });
    const [[price]] = await db.query("SELECT hpp_cost, gross_profit FROM menu_item_prices WHERE menu_item_id = ?", [paket.id]);
    assert.deepEqual([Number(price.hpp_cost), Number(price.gross_profit)], [0, 21000]);

    // The POS hides a package while one of its menus is unavailable.
    await request("PUT", `/api/menu-item/${rotiIsi.id}`, {
      as: "admin",
      body: {
        categoryId: plainCategory.body.data.id, name: "Roti Isi Paket", price: 12000,
        ingredients: [{ stockItemId: roti, quantity: 1 }], isAvailable: false,
      },
    });
    const posMenus = await request("GET", "/api/menu-item", { as: "cashier" });
    assert.equal(posMenus.body.data.some((item) => item.id === paket.id), false);
    const adminMenus = await request("GET", "/api/menu-item?includeUnavailable=true", { as: "admin" });
    const listed = adminMenus.body.data.find((item) => item.id === paket.id);
    assert.deepEqual(listed.bundleItems.map((item) => item.isAvailable), [true, false, true]);

    // Deleting the order returns the bahan.
    const removed = await request("DELETE", `/api/order/${order.body.data.id}`, { as: "admin" });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(await stocks(), [1000, 10]);

    // Moved to an ordinary category, the package becomes a menu with a recipe.
    const plain = await request("PUT", `/api/menu-item/${paket.id}`, {
      as: "admin",
      body: {
        categoryId: coffee.id, name: "Paket Hemat", price: 30000,
        bundleItems: [{ menuItemId: kopi.id, quantity: 2 }],
        ingredients: [{ stockItemId: roti, quantity: 1 }],
      },
    });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.deepEqual([plain.body.data.isBundle, plain.body.data.bundleItems.length, plain.body.data.ingredients.length], [false, 0, 1]);
    assert.equal((await request("DELETE", `/api/menu-item/${kopi.id}`, { as: "admin" })).status, 200);
  });

  it("sells a promo package with menus the cashier picks from a category", async () => {
    const categoryOf = async (body) => {
      const created = await request("POST", "/api/category", { as: "admin", body });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body.data;
    };
    const promo = await categoryOf({ name: "Promo Pilih", icon: "🏷️", isBundle: true });
    const kopiCat = await categoryOf({ name: "Kopi Pilih Cat", icon: "☕" });
    const snackCat = await categoryOf({ name: "Snack Pilih Cat", icon: "🍟" });

    const stockOf = async (name, unit, averageCost) => {
      const created = await request("POST", "/api/stock-item", {
        as: "admin",
        body: { name, category: "Bahan", unit, stock: 1000 },
      });
      await request("PATCH", `/api/stock-item/${created.body.data.id}/cogs`, { as: "admin", body: { averageCost } });
      return created.body.data.id;
    };
    const espresso = await stockOf("Espresso Pilih", "gr", 100);
    const susu = await stockOf("Susu Pilih", "ml", 20);
    const menuOf = async (body) => {
      const created = await request("POST", "/api/menu-item", { as: "admin", body });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body.data;
    };
    const americano = await menuOf({
      categoryId: kopiCat.id, name: "Americano Pilih", price: 15000,
      ingredients: [{ stockItemId: espresso, quantity: 10 }],
    });
    const latte = await menuOf({
      categoryId: kopiCat.id, name: "Latte Pilih", price: 20000,
      ingredients: [{ stockItemId: espresso, quantity: 10 }, { stockItemId: susu, quantity: 100 }],
    });
    const kentang = await menuOf({ categoryId: snackCat.id, name: "Kentang Pilih", price: 10000, hppCost: 2500 });

    const fromPromo = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: promo.id, name: "Paket Salah", price: 30000, bundleChoices: [{ categoryId: promo.id, quantity: 2 }] },
    });
    assert.equal(fromPromo.status, 400);
    assert.equal(fromPromo.body.message, "Pilihan paket tidak bisa dari Kategori Promo: Promo Pilih.");

    // 2 coffees of the cashier's choice + 1 Kentang.
    const paket = await menuOf({
      categoryId: promo.id, name: "Paket Pilih", price: 35000, hppCost: 9999, grossProfit: 20000,
      bundleItems: [{ menuItemId: kentang.id, quantity: 1 }],
      bundleChoices: [{ categoryId: kopiCat.id, quantity: 2 }],
    });
    assert.deepEqual(
      paket.bundleChoices.map(({ categoryId, categoryName, quantity }) => ({ categoryId, categoryName, quantity })),
      [{ categoryId: kopiCat.id, categoryName: "Kopi Pilih Cat", quantity: 2 }]
    );
    assert.deepEqual([paket.hppCost, paket.grossProfit], [0, 20000]);

    const orderWith = (bundleChoices) =>
      request("POST", "/api/order", {
        as: "cashier",
        body: {
          customerDetails: { name: "Pilih" },
          orderType: "Offline",
          orderStatus: "In Progress",
          bills: { total: 70000, tax: 0, totalWithTax: 70000 },
          items: [{
            id: `${promo.id}-${paket.id}-pilih`,
            sourceMenuItemId: paket.id,
            name: "Paket Pilih",
            quantity: 2,
            pricePerQuantity: 35000,
            price: 70000,
            bundleChoices,
          }],
          paymentMethod: "Cash",
        },
      });
    const missing = await orderWith([{ menuItemId: americano.id, quantity: 1 }]);
    assert.equal(missing.status, 400);
    assert.equal(missing.body.message, "Pilih 2 menu Kopi Pilih Cat untuk Paket Pilih.");
    const wrongCategory = await orderWith([{ menuItemId: americano.id, quantity: 1 }, { menuItemId: kentang.id, quantity: 1 }]);
    assert.equal(wrongCategory.status, 400);
    assert.equal(wrongCategory.body.message, "Menu pilihan paket tidak sesuai category paket.");

    const stocks = async () => {
      const [rows] = await db.query("SELECT id, stock FROM stock_raw_items WHERE id IN (?) ORDER BY id", [[espresso, susu]]);
      return rows.map((row) => Number(row.stock));
    };
    assert.deepEqual(await stocks(), [1000, 1000]);

    // Two packages, each with an Americano and a Latte.
    const order = await orderWith([{ menuItemId: americano.id, quantity: 1 }, { menuItemId: latte.id, quantity: 1 }]);
    assert.equal(order.status, 201, JSON.stringify(order.body));
    assert.deepEqual(
      order.body.data.items[0].bundleChoices.map(({ menuItemId, name, quantity }) => ({ menuItemId, name, quantity })),
      [
        { menuItemId: americano.id, name: "Americano Pilih", quantity: 1 },
        { menuItemId: latte.id, name: "Latte Pilih", quantity: 1 },
      ]
    );
    assert.deepEqual(await stocks(), [960, 800]);
    const [[sold]] = await db.query("SELECT id, hpp_cost FROM order_items WHERE order_id = ?", [order.body.data.id]);
    assert.equal(Number(sold.hpp_cost), 6500);
    const [lines] = await db.query(
      "SELECT stock_item_name AS name, quantity, cost FROM order_item_costs WHERE order_item_id = ? ORDER BY id",
      [sold.id]
    );
    assert.deepEqual(
      lines.map(({ name, quantity, cost }) => ({ name, quantity: Number(quantity), cost })),
      [
        { name: "Kentang Pilih", quantity: 1, cost: 2500 },
        { name: "Espresso Pilih", quantity: 20, cost: 2000 },
        { name: "Susu Pilih", quantity: 100, cost: 2000 },
      ]
    );

    // A choice may offer only some menus of its category.
    const onlyAmericano = await menuOf({
      categoryId: promo.id, name: "Paket Americano", price: 15000,
      bundleChoices: [{ categoryId: kopiCat.id, quantity: 1, menuItemIds: [americano.id] }],
    });
    assert.deepEqual(onlyAmericano.bundleChoices.map((choice) => choice.menuItemIds), [[americano.id]]);
    const pickOf = (menuId) =>
      request("POST", "/api/order", {
        as: "cashier",
        body: {
          customerDetails: { name: "Pilih" },
          orderType: "Offline",
          orderStatus: "In Progress",
          bills: { total: 15000, tax: 0, totalWithTax: 15000 },
          items: [{
            id: `${promo.id}-${onlyAmericano.id}~1`, sourceMenuItemId: onlyAmericano.id, name: "Paket Americano",
            quantity: 1, pricePerQuantity: 15000, price: 15000, bundleChoices: [{ menuItemId: menuId, quantity: 1 }],
          }],
          paymentMethod: "Cash",
        },
      });
    const notOffered = await pickOf(latte.id);
    assert.equal(notOffered.status, 400);
    assert.equal(notOffered.body.message, "Menu pilihan paket tidak sesuai category paket.");
    const offered = await pickOf(americano.id);
    assert.equal(offered.status, 201, JSON.stringify(offered.body));
    assert.equal((await request("DELETE", `/api/order/${offered.body.data.id}`, { as: "admin" })).status, 200);
    const wrongMenu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: {
        categoryId: promo.id, name: "Paket Salah Menu", price: 15000,
        bundleChoices: [{ categoryId: kopiCat.id, quantity: 1, menuItemIds: [paket.id] }],
      },
    });
    assert.equal(wrongMenu.status, 400);
    assert.equal(wrongMenu.body.message, "Menu pilihan paket harus menu biasa, bukan paket.");
    // An offered menu moved to another category can still be picked.
    await db.query("UPDATE menu_items SET category_id = ? WHERE id = ?", [snackCat.id, americano.id]);
    const movedPick = await pickOf(americano.id);
    assert.equal(movedPick.status, 201, JSON.stringify(movedPick.body));
    assert.equal((await request("DELETE", `/api/order/${movedPick.body.data.id}`, { as: "admin" })).status, 200);
    await db.query("UPDATE menu_items SET category_id = ? WHERE id = ?", [kopiCat.id, americano.id]);
    // A menu offered by a choice cannot be deleted.
    const deleteOffered = await request("DELETE", `/api/menu-item/${americano.id}`, { as: "admin" });
    assert.equal(deleteOffered.status, 409);
    assert.equal(
      deleteOffered.body.message,
      "Menu ini dipakai di paket Paket Americano. Hapus dari paket dulu."
    );

    // A promo with a discount: 100% off its menus (e.g. a Google Maps review).
    const review = await menuOf({
      categoryId: promo.id, name: "Review GMaps", price: 0, discountPercent: 100,
      bundleChoices: [{ categoryId: kopiCat.id, quantity: 2 }],
    });
    assert.equal(review.discountPercent, 100);
    // Only a promo keeps a discount.
    assert.equal(
      (await menuOf({ categoryId: snackCat.id, name: "Snack Diskon", price: 5000, discountPercent: 50 }))
        .discountPercent,
      0
    );

    // The category offered by a package stays an ordinary category and is kept.
    const toPromo = await request("PUT", `/api/category/${kopiCat.id}`, {
      as: "admin",
      body: { name: "Kopi Pilih Cat", icon: "☕", isBundle: true },
    });
    assert.equal(toPromo.status, 400);
    assert.equal(
      toPromo.body.message,
      "Category ini jadi pilihan di paket Paket Americano, Paket Pilih, Review GMaps, jadi tidak bisa dijadikan Kategori Promo."
    );
    const deleteCategory = await request("DELETE", `/api/category/${kopiCat.id}`, { as: "admin" });
    assert.equal(deleteCategory.status, 409);

    // The POS hides the package while its category has no available menu.
    const hide = (menu, isAvailable) =>
      request("PUT", `/api/menu-item/${menu.id}`, {
        as: "admin",
        body: {
          categoryId: kopiCat.id, name: menu.name, price: menu.regularPrice ?? menu.price,
          ingredients: menu.ingredients.map(({ stockItemId, quantity }) => ({ stockItemId, quantity })),
          isAvailable,
        },
      });
    await hide(americano, false);
    let posMenus = await request("GET", "/api/menu-item", { as: "cashier" });
    assert.equal(posMenus.body.data.some((item) => item.id === paket.id), true);
    await hide(latte, false);
    posMenus = await request("GET", "/api/menu-item", { as: "cashier" });
    assert.equal(posMenus.body.data.some((item) => item.id === paket.id), false);

    // Deleting the order returns the bahan of the picked menus.
    const removed = await request("DELETE", `/api/order/${order.body.data.id}`, { as: "admin" });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(await stocks(), [1000, 1000]);
  });

  it("lets a promo choice offer menus of several categories under its own name and outlive its category", async () => {
    const categoryOf = async (body) => {
      const created = await request("POST", "/api/category", { as: "admin", body });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body.data;
    };
    const menuOf = async (body) => {
      const created = await request("POST", "/api/menu-item", { as: "admin", body });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body.data;
    };
    const choicesOf = (item) =>
      item.bundleChoices.map(({ categoryId, label, categoryName, menuItemIds }) => ({ categoryId, label, categoryName, menuItemIds }));
    const promo = await categoryOf({ name: "Promo Gabung", icon: "🏷️", isBundle: true });
    const lama = await categoryOf({ name: "Coffee Lama", icon: "☕" });
    const black = await categoryOf({ name: "Black Gabung", icon: "☕" });
    const white = await categoryOf({ name: "White Gabung", icon: "🥛" });
    const americano = await menuOf({ categoryId: black.id, name: "Americano Gabung", price: 15000, hppCost: 3000 });
    const latte = await menuOf({ categoryId: white.id, name: "Latte Gabung", price: 20000, hppCost: 5000 });
    const usang = await menuOf({ categoryId: lama.id, name: "Kopi Usang", price: 10000, hppCost: 1000 });

    // Pilihan Coffee Lama offers a Black and a White menu.
    const siang = await menuOf({
      categoryId: promo.id, name: "Siang Gabung", price: 35000,
      bundleChoices: [{ categoryId: lama.id, quantity: 1, menuItemIds: [americano.id, latte.id] }],
    });
    assert.deepEqual(choicesOf(siang), [
      { categoryId: lama.id, label: null, categoryName: "Coffee Lama", menuItemIds: [americano.id, latte.id] },
    ]);
    // A choice may carry its own name.
    const pagi = await menuOf({
      categoryId: promo.id, name: "Pagi Gabung", price: 20000,
      bundleChoices: [{ categoryId: black.id, label: "  Kopi   Apa Saja ", quantity: 1, menuItemIds: [americano.id, latte.id] }],
    });
    assert.deepEqual(choicesOf(pagi), [
      { categoryId: black.id, label: "Kopi Apa Saja", categoryName: "Kopi Apa Saja", menuItemIds: [americano.id, latte.id] },
    ]);

    // A choice offering the whole category (no menus of its own) still keeps it.
    const semua = await menuOf({
      categoryId: promo.id, name: "Semua Lama", price: 10000, bundleChoices: [{ categoryId: lama.id, quantity: 1 }],
    });
    let deleted = await request("DELETE", `/api/category/${lama.id}`, { as: "admin" });
    assert.equal(deleted.status, 409);
    assert.equal(deleted.body.message, "Category ini jadi pilihan di paket Semua Lama. Pilih menu pilihannya dulu di paket.");
    assert.equal((await request("DELETE", `/api/menu-item/${semua.id}`, { as: "admin" })).status, 200);

    // Deleting Coffee Lama takes its own menus; Siang Gabung keeps "Coffee Lama".
    deleted = await request("DELETE", `/api/category/${lama.id}`, { as: "admin" });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal((await db.query("SELECT id FROM menu_items WHERE id = ?", [usang.id]))[0].length, 0);
    const posMenus = await request("GET", "/api/menu-item", { as: "cashier" });
    const kept = posMenus.body.data.find((item) => item.id === siang.id);
    assert.ok(kept, "the promo stays on sale");
    assert.deepEqual(choicesOf(kept), [
      { categoryId: null, label: "Coffee Lama", categoryName: "Coffee Lama", menuItemIds: [americano.id, latte.id] },
    ]);

    const order = await request("POST", "/api/order", {
      as: "cashier",
      body: {
        customerDetails: { name: "Gabung" },
        orderType: "Offline",
        orderStatus: "In Progress",
        bills: { total: 35000, tax: 0, totalWithTax: 35000 },
        items: [{
          id: `${promo.id}-${siang.id}~1`, sourceMenuItemId: siang.id, name: "Siang Gabung",
          quantity: 1, pricePerQuantity: 35000, price: 35000, bundleChoices: [{ menuItemId: latte.id, quantity: 1 }],
        }],
        paymentMethod: "Cash",
      },
    });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    assert.equal((await request("DELETE", `/api/order/${order.body.data.id}`, { as: "admin" })).status, 200);

    // Saved again without a category: it needs its name and menus.
    const renamed = await request("PUT", `/api/menu-item/${siang.id}`, {
      as: "admin",
      body: {
        categoryId: promo.id, name: "Siang Gabung", price: 35000,
        bundleChoices: [{ categoryId: null, label: "Coffee", quantity: 1, menuItemIds: [americano.id, latte.id] }],
      },
    });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.deepEqual(choicesOf(renamed.body.data), [
      { categoryId: null, label: "Coffee", categoryName: "Coffee", menuItemIds: [americano.id, latte.id] },
    ]);
    const nameless = await request("PUT", `/api/menu-item/${siang.id}`, {
      as: "admin",
      body: {
        categoryId: promo.id, name: "Siang Gabung", price: 35000,
        bundleChoices: [{ categoryId: null, label: " ", quantity: 1, menuItemIds: [americano.id] }],
      },
    });
    assert.equal(nameless.status, 400);
    assert.equal(nameless.body.message, "Paket minimal berisi 1 menu.");

    for (const category of [promo, black, white]) {
      assert.equal((await request("DELETE", `/api/category/${category.id}`, { as: "admin" })).status, 200);
    }
  });

  it("keeps a line discount: the charged price, the percent and the rupiah taken off", async () => {
    const [[menu]] = await db.query(
      `SELECT mi.id, mi.category_id FROM menu_items mi
       JOIN menu_item_prices mip ON mip.menu_item_id = mi.id
       WHERE mip.regular_price > 0 ORDER BY mi.id LIMIT 1`
    );
    const line = (extra) => ({
      id: `${menu.category_id}-${menu.id}`,
      sourceMenuItemId: menu.id,
      name: "Diskon Test",
      quantity: 2,
      pricePerQuantity: 20000,
      ...extra,
    });
    const order = await request("POST", "/api/order", {
      as: "cashier",
      body: {
        customerDetails: { name: "Review GMaps" },
        orderType: "Offline",
        orderStatus: "In Progress",
        bills: { total: 30000, tax: 0, totalWithTax: 30000 },
        items: [
          // A free line (100%) for a Google Maps review, one at 25% off.
          line({ discountPercent: 100, price: 0 }),
          line({ discountPercent: 25, price: 30000 }),
          // Out of range percents are clamped.
          line({ discountPercent: 150, price: 0 }),
        ],
        paymentMethod: "Cash",
        allowNegativeStock: true,
      },
    });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    assert.deepEqual(
      order.body.data.items.map(({ pricePerQuantity, discountPercent, discountAmount, price }) => ({
        pricePerQuantity, discountPercent, discountAmount, price,
      })),
      [
        { pricePerQuantity: 0, discountPercent: 100, discountAmount: 40000, price: 0 },
        { pricePerQuantity: 15000, discountPercent: 25, discountAmount: 10000, price: 30000 },
        { pricePerQuantity: 0, discountPercent: 100, discountAmount: 40000, price: 0 },
      ]
    );
    // The HPP of a free line is still the cost of the menu.
    const [[hpp]] = await db.query(
      "SELECT MIN(hpp_cost) AS low, MAX(hpp_cost) AS high FROM order_items WHERE order_id = ?",
      [order.body.data.id]
    );
    assert.equal(Number(hpp.low), Number(hpp.high));
    assert.equal((await request("DELETE", `/api/order/${order.body.data.id}`, { as: "admin" })).status, 200);
  });

  it("stores whole-rupiah average costs but keeps the exact stock value", async () => {
    const stock = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Matcha Nilai", category: "Bahan", unit: "gr", stock: 1600 },
    });
    const id = stock.body.data.id;

    // 800 gr package for Rp169.000 -> Rp211,25 per gr.
    const cogs = await request("PATCH", `/api/stock-item/${id}/cogs`, {
      as: "admin",
      body: { averageCost: 211.25 },
    });
    assert.equal(cogs.body.data.averageCost, 211);
    assert.equal(cogs.body.data.stockValue, 338000);

    // Ubah (Edit Bahan) leaves the stock and its exact value alone: stock
    // moves through Penyesuaian Stok.
    const edited = await request("PUT", `/api/stock-item/${id}`, {
      as: "admin",
      body: { name: "Matcha Nilai", category: "Bahan", unit: "gr", stock: 800 },
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.deepEqual([edited.body.data.stock, edited.body.data.stockValue], [1600, 338000]);
  });

  it("never stores a negative stock value when COGS is set on negative stock", async () => {
    const stock = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Susu Minus", category: "Bahan", unit: "ml", stock: 0 },
    });
    const id = stock.body.data.id;
    // Orders with allowNegativeStock can push stock below zero.
    await db.query("UPDATE stock_raw_items SET stock = -1500 WHERE id = ?", [id]);

    const cogs = await request("PATCH", `/api/stock-item/${id}/cogs`, {
      as: "admin",
      body: { averageCost: 20 },
    });
    assert.equal(cogs.body.data.averageCost, 20);
    assert.equal(cogs.body.data.stockValue, 0, "the dialog preview shows Rp 0 as well");
  });

  it("Stock Opname (Penyesuaian Stok) sets the counted stock and keeps the selisih as Selisih Opname", async () => {
    const addRaw = async (name, stock, averageCost, extra = {}) => {
      const created = await request("POST", "/api/stock-item", {
        as: "admin",
        body: { name, category: "Bahan", unit: "gr", stock, ...extra },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      if (averageCost) {
        await request("PATCH", `/api/stock-item/${created.body.data.id}/cogs`, { as: "admin", body: { averageCost } });
      }
      return created.body.data.id;
    };
    const gula = await addRaw("Gula Opname", 1000, 20);
    const kopi = await addRaw("Kopi Opname", 500, 100);
    const cocok = await addRaw("Teh Opname", 300, 10);
    const bebas = await addRaw("Es Opname", 0, 0, { isUnlimited: true });
    const tanpaCogs = await addRaw("Aqua Opname", 10, 0);
    const rawRow = async (id) => {
      const [[row]] = await db.query("SELECT stock, stock_value FROM stock_raw_items WHERE id = ?", [id]);
      return [Number(row.stock), Number(row.stock_value)];
    };
    const opname = (as, body) => request("POST", "/api/stock-item/opnames", { as, body });

    // Bad counts change nothing.
    for (const body of [
      { kind: "raw", counts: [] },
      { kind: "lainnya", counts: [{ itemId: gula, actualStock: 1 }] },
      { kind: "raw", counts: [{ itemId: gula, actualStock: -1 }] },
      { kind: "raw", counts: [{ itemId: gula, actualStock: "" }] },
      { kind: "raw", counts: [{ itemId: gula, actualStock: 1 }, { itemId: gula, actualStock: 2 }] },
      { kind: "raw", counts: [{ itemId: gula, actualStock: 1 }, { itemId: bebas, actualStock: 2 }] },
    ]) {
      assert.equal((await opname("cashier", body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await opname("cashier", { kind: "raw", counts: [{ itemId: 999999, actualStock: 1 }] })).status, 404);
    assert.deepEqual(await rawRow(gula), [1000, 20000]);

    // Kasir counts: Gula 100 gr kurang (Rp 2.000 lost), Kopi 10 gr lebih
    // (Rp 1.000 back), Teh as in the system (no row).
    const counted = await opname("cashier", {
      kind: "raw",
      note: "opname mingguan",
      counts: [
        { itemId: gula, actualStock: 900 },
        { itemId: kopi, actualStock: "510" },
        { itemId: cocok, actualStock: 300 },
      ],
    });
    assert.equal(counted.status, 201);
    assert.deepEqual(
      counted.body.data.lines.map((line) => [line.itemId, line.systemStock, line.actualStock, line.difference, line.cost]),
      [[gula, 1000, 900, 100, 2000], [kopi, 500, 510, -10, -1000]]
    );
    assert.equal(counted.body.data.totalCost, 1000);
    assert.deepEqual(await rawRow(gula), [900, 18000]);
    assert.deepEqual(await rawRow(kopi), [510, 51000]);
    assert.deepEqual(await rawRow(cocok), [300, 3000]);
    const same = await opname("cashier", { kind: "raw", counts: [{ itemId: cocok, actualStock: 300 }] });
    assert.deepEqual([same.status, same.body.data.lines, same.body.message], [201, [], "Stok fisik cocok dengan sistem."]);

    // A bahan without a COGS is counted too, and a stock below 0
    // (sold before it was bought) is set right at the latest unit cost.
    assert.equal((await opname("cashier", { kind: "raw", counts: [{ itemId: tanpaCogs, actualStock: 8 }] })).status, 201);
    assert.equal((await rawRow(tanpaCogs))[0], 8);
    await db.query("UPDATE stock_raw_items SET stock = -2, stock_value = 0, unit_cost = 50 WHERE id = ?", [cocok]);
    const minus = await opname("cashier", { kind: "raw", counts: [{ itemId: cocok, actualStock: 4 }] });
    assert.deepEqual(
      minus.body.data.lines.map((line) => [line.systemStock, line.difference, line.cost]),
      [[-2, -6, -200]]
    );
    assert.deepEqual(await rawRow(cocok), [4, 200]);

    // Bahan olahan: 10 porsi worth Rp 10.000, 7 counted.
    const nasi = await request("POST", "/api/stock-item/semi", {
      as: "admin",
      body: { name: "Nasi Opname", unit: "porsi", components: [{ stockItemId: gula, quantity: 1 }] },
    });
    assert.equal(nasi.status, 201, JSON.stringify(nasi.body));
    const nasiId = nasi.body.data.id;
    await db.query("UPDATE stock_semi_items SET stock = 10, stock_value = 10000, unit_cost = 1000 WHERE id = ?", [nasiId]);
    const semiCount = await opname("cashier", { kind: "semi", counts: [{ itemId: nasiId, actualStock: 7 }] });
    assert.deepEqual(semiCount.body.data.lines.map((line) => [line.difference, line.cost]), [[3, 3000]]);
    const [[semiRow]] = await db.query("SELECT stock, stock_value FROM stock_semi_items WHERE id = ?", [nasiId]);
    assert.deepEqual([Number(semiRow.stock), Number(semiRow.stock_value)], [7, 7000]);

    // Riwayat Opname per kind, and both summed per day for Metrik.
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
    const list = async (query) => (await request("GET", `/api/stock-item/opnames${query}`, { as: "cashier" })).body.data;
    const raw = await list(`?kind=raw&from=${today}&to=${today}`);
    const ours = raw.opnames.filter((row) => [gula, kopi].includes(row.itemId));
    assert.deepEqual(
      ours.map((row) => [row.kind, row.itemName, row.difference, row.unit, row.cost, row.note, row.userName]),
      [
        ["raw", "Kopi Opname", -10, "gr", -1000, "opname mingguan", "cashier"],
        ["raw", "Gula Opname", 100, "gr", 2000, "opname mingguan", "cashier"],
      ]
    );
    assert.ok((await list("?kind=semi")).opnames.every((row) => row.kind === "semi"));
    const both = await list(`?from=${today}&to=${today}`);
    assert.equal(
      both.dailyTotals.find((day) => day.date === today).cost,
      both.opnames.reduce((total, row) => total + row.cost, 0)
    );
    assert.equal((await request("GET", "/api/stock-item/opnames?kind=lainnya", { as: "cashier" })).status, 400);

    // Undo: admins, the latest count of the item only.
    await opname("admin", { kind: "raw", counts: [{ itemId: gula, actualStock: 850 }] });
    const gulaRows = (await list("?kind=raw")).opnames.filter((row) => row.itemId === gula);
    const undo = (as, id) => request("DELETE", `/api/stock-item/opnames/raw/${id}`, { as });
    assert.equal((await undo("cashier", gulaRows[0].id)).status, 403);
    assert.equal((await undo("admin", gulaRows[1].id)).status, 409);
    assert.equal((await undo("admin", gulaRows[0].id)).status, 200);
    assert.deepEqual(await rawRow(gula), [900, 18000]);
    const kopiRow = ours[0];
    assert.equal((await undo("admin", kopiRow.id)).status, 200);
    assert.deepEqual(await rawRow(kopi), [500, 50000]);
    assert.equal((await request("DELETE", `/api/stock-item/opnames/lainnya/${kopiRow.id}`, { as: "admin" })).status, 404);
    // Deleting the bahan keeps its riwayat.
    assert.equal((await request("DELETE", `/api/stock-item/semi/${nasiId}`, { as: "admin" })).status, 200);
    assert.ok((await list("?kind=semi")).opnames.some((row) => row.itemName === "Nasi Opname"));
  });

  it("Modul 3: throws bahan baku away with a bukti foto and lists the kerugian of both kinds", async () => {
    const created = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Susu Buang", category: "Bahan", unit: "ml", stock: 1000 },
    });
    const id = created.body.data.id;
    await request("PATCH", `/api/stock-item/${id}/cogs`, { as: "admin", body: { averageCost: 20 } });
    const rawRow = async () => {
      const [[row]] = await db.query("SELECT stock, stock_value FROM stock_raw_items WHERE id = ?", [id]);
      return [Number(row.stock), Number(row.stock_value)];
    };
    const buang = (as, body) => request("POST", `/api/stock-item/${id}/wastes`, { as, body });

    // Kasir must attach a real photo; nothing leaves stock until then.
    assert.equal((await buang("cashier", { quantity: 250, reason: "Basi" })).status, 400);
    const fake = new FormData();
    fake.append("quantity", "250");
    fake.append("reason", "Basi");
    fake.append("files", new Blob(["not an image"], { type: "image/jpeg" }), "susu.jpg");
    assert.equal((await buang("cashier", fake)).status, 400);
    assert.equal((await buang("cashier", wasteForm({ quantity: 250, reason: "Tumpah" }))).status, 400);
    assert.deepEqual(await rawRow(), [1000, 20000]);

    // 250 ml basi at Rp 20 per ml: Rp 5.000 leaves the stock value.
    const spoiled = await buang("cashier", wasteForm({ quantity: 250, reason: "Basi", note: "kulkas mati" }, 2));
    assert.equal(spoiled.status, 201);
    assert.deepEqual(await rawRow(), [750, 15000]);
    // Admins may skip the photo; more than the stock is refused.
    assert.equal((await buang("admin", { quantity: 751, reason: "Expired" })).status, 409);
    assert.equal((await buang("admin", { quantity: 50, reason: "Jatuh" })).status, 201);
    assert.deepEqual(await rawRow(), [700, 14000]);

    // Bahan baku whose stock is not counted cannot be thrown away.
    const unlimited = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Air Galon Bebas", category: "Bahan", unit: "ml", stock: 0, isUnlimited: true },
    });
    const freeWaste = await request("POST", `/api/stock-item/${unlimited.body.data.id}/wastes`, {
      as: "admin",
      body: { quantity: 1, reason: "Basi" },
    });
    assert.equal(freeWaste.status, 400);

    // Riwayat Kerugian: bahan baku and bahan olahan together, newest
    // first, with the day's total over both kinds.
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
    const history = (await request("GET", `/api/stock-item/wastes?from=${today}&to=${today}`, { as: "cashier" })).body.data;
    const susu = history.wastes.filter((waste) => waste.kind === "raw" && waste.itemId === id);
    assert.deepEqual(
      susu.map((waste) => [waste.quantity, waste.unit, waste.cost, waste.reason, waste.note, waste.photos.length]),
      [[50, "ml", 1000, "Jatuh", "", 0], [250, "ml", 5000, "Basi", "kulkas mati", 2]]
    );
    assert.equal(
      history.dailyTotals.find((day) => day.date === today).cost,
      history.wastes.reduce((total, waste) => total + waste.cost, 0)
    );
    // Each tab's Riwayat Kerugian lists its own kind only.
    const ofKind = async (kind) =>
      (await request("GET", `/api/stock-item/wastes?kind=${kind}`, { as: "cashier" })).body.data;
    const rawOnly = await ofKind("raw");
    assert.ok(rawOnly.wastes.length >= 2 && rawOnly.wastes.every((waste) => waste.kind === "raw"));
    assert.equal(
      rawOnly.dailyTotals.find((day) => day.date === today).cost,
      rawOnly.wastes.filter((waste) => waste.wasteDate === today).reduce((total, waste) => total + waste.cost, 0)
    );
    assert.ok((await ofKind("semi")).wastes.every((waste) => waste.kind === "semi"));
    assert.equal((await request("GET", "/api/stock-item/wastes?kind=lainnya", { as: "cashier" })).status, 400);

    // Bukti foto: logged-in users only.
    const [photo] = susu[1].photos;
    assert.equal((await fetch(`${server.baseUrl}${photo.url}`)).status, 401);
    const served = await fetch(`${server.baseUrl}${photo.url}`, { headers: { Cookie: cookies.cashier } });
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), TINY_PNG);
    assert.equal((await request("GET", "/api/stock-item/waste-photos/lainnya/1", { as: "cashier" })).status, 404);

    // Undo: admins, latest write-off of the item only; its photos go too.
    const undo = (as, wasteId) => request("DELETE", `/api/stock-item/wastes/${wasteId}`, { as });
    assert.equal((await undo("admin", susu[1].id)).status, 409);
    assert.equal((await undo("cashier", susu[0].id)).status, 403);
    assert.equal((await undo("admin", susu[0].id)).status, 200);
    assert.deepEqual(await rawRow(), [750, 15000]);
    assert.equal((await undo("admin", susu[1].id)).status, 200);
    assert.deepEqual(await rawRow(), [1000, 20000]);
    assert.equal((await request("GET", photo.url, { as: "cashier" })).status, 404);
  });

  it("cooks with a bahan baku short of stock and takes it below 0", async () => {
    const addRaw = async (name, unit, stock, averageCost) => {
      const created = await request("POST", "/api/stock-item", {
        as: "admin",
        body: { name, category: "Bahan", unit, stock },
      });
      await request("PATCH", `/api/stock-item/${created.body.data.id}/cogs`, {
        as: "admin",
        body: { averageCost },
      });
      return created.body.data.id;
    };
    const rawRow = async (id) => {
      const [[row]] = await db.query("SELECT stock, stock_value FROM stock_raw_items WHERE id = ?", [id]);
      return [Number(row.stock), Number(row.stock_value)];
    };
    const cabeId = await addRaw("Cabe Minus", "gr", 100, 50);
    const minyakId = await addRaw("Minyak Minus", "ml", 1000, 20);
    const created = await request("POST", "/api/stock-item/semi", {
      as: "admin",
      body: {
        name: "Sambal Minus",
        unit: "porsi",
        defaultPortions: 20,
        components: [{ stockItemId: cabeId, quantity: 250 }, { stockItemId: minyakId, quantity: 100 }],
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const sambal = created.body.data;
    // Takaran standar before any cooking: HPP standar (250 x 50 + 100 x 20) / 20.
    assert.deepEqual([sambal.defaultPortions, sambal.recipeCost, sambal.standardUnitCost], [20, 14500, 725]);

    // 250 gr cabe with 100 gr in stock: saved, cabe goes to -150 gr.
    const cooked = await request("POST", `/api/stock-item/semi/${sambal.id}/productions`, {
      as: "cashier",
      body: { items: [{ stockItemId: cabeId, quantity: 250 }, { stockItemId: minyakId, quantity: 100 }], portionQuantity: 20 },
    });
    assert.equal(cooked.status, 201, JSON.stringify(cooked.body));
    assert.deepEqual(await rawRow(cabeId), [-150, 0]);
    assert.deepEqual(await rawRow(minyakId), [900, 18000]);
    // The cooking costs every gram used: 250 x 50 + 100 x 20.
    const [[semi]] = await db.query("SELECT stock, stock_value, unit_cost FROM stock_semi_items WHERE id = ?", [sambal.id]);
    assert.deepEqual([Number(semi.stock), Number(semi.stock_value), semi.unit_cost], [20, 14500, 725]);

    // A cooking with other quantities leaves the takaran standar as it is.
    const other = await request("POST", `/api/stock-item/semi/${sambal.id}/productions`, {
      as: "cashier",
      body: { items: [{ stockItemId: minyakId, quantity: 50 }], portionQuantity: 5 },
    });
    assert.equal(other.status, 201, JSON.stringify(other.body));
    assert.deepEqual(other.body.data.components.map((c) => c.quantity), [250, 100]);
    assert.equal(other.body.data.defaultPortions, 20);
    const undoOther = await db.query(
      "SELECT id FROM stock_semi_item_productions WHERE semi_item_id = ? ORDER BY id DESC LIMIT 1",
      [sambal.id]
    );
    assert.equal(
      (await request("DELETE", `/api/stock-item/semi/productions/${undoOther[0][0].id}`, { as: "admin" })).status,
      200
    );

    // "Simpan Takaran Standar" at Catat Masak (the recipe's blueprint): new
    // takaran and porsi, no stock moved.
    const standard = (as, body) => request("PUT", `/api/stock-item/semi/${sambal.id}/standard`, { as, body });
    const takaran = (cabe, minyak, portionQuantity) => ({
      items: [{ stockItemId: cabeId, quantity: cabe }, { stockItemId: minyakId, quantity: minyak }].filter((used) => used.quantity),
      portionQuantity,
    });
    const before = [await rawRow(cabeId), await rawRow(minyakId)];
    const savedDefault = await standard("cashier", takaran(300, 50, 25));
    assert.equal(savedDefault.status, 200, JSON.stringify(savedDefault.body));
    // 20 cooked portions in stock keep their cooking's COGS (725).
    assert.equal(
      savedDefault.body.message,
      "Takaran standar Sambal Minus disimpan. COGS tetap dari porsi yang sudah dimasak sampai stoknya habis."
    );
    assert.deepEqual(
      [
        savedDefault.body.data.components.map((c) => c.quantity),
        savedDefault.body.data.defaultPortions,
        savedDefault.body.data.standardUnitCost,
        savedDefault.body.data.averageCost,
      ],
      [[300, 50], 25, 640, 725]
    );
    assert.deepEqual([await rawRow(cabeId), await rawRow(minyakId)], before);
    assert.equal((await standard("cashier", { items: [], portionQuantity: 25 })).body.message, "Isi jumlah bahan baku yang dipakai.");
    assert.equal(
      (await standard("cashier", { items: [{ stockItemId: cabeId, quantity: 1 }] })).body.message,
      "Isi jumlah porsi jadi."
    );
    const [[outsider]] = await db.query("SELECT id FROM stock_raw_items WHERE id NOT IN (?) LIMIT 1", [[cabeId, minyakId]]);
    const notComposed = await standard("cashier", { items: [{ stockItemId: outsider.id, quantity: 1 }], portionQuantity: 5 });
    assert.equal(notComposed.status, 400);
    assert.match(notComposed.body.message, /bukan komposisi Sambal Minus/);

    // Ubah Bahan Olahan sends no takaran or porsi: the default stays. Through
    // the API a quantity changes it; defaultPortions empty clears it.
    const save = (body) => request("PUT", `/api/stock-item/semi/${sambal.id}`, { as: "admin", body: { name: "Sambal Minus", ...body } });
    const renamed = await save({ resetDaily: false, components: [{ stockItemId: cabeId }, { stockItemId: minyakId }] });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.deepEqual([renamed.body.data.components.map((c) => c.quantity), renamed.body.data.defaultPortions], [[300, 50], 25]);
    const kept = await save({ components: [{ stockItemId: cabeId, quantity: 200 }, { stockItemId: minyakId }] });
    assert.deepEqual([kept.body.data.components.map((c) => c.quantity), kept.body.data.defaultPortions], [[200, 50], 25]);
    const cleared = await save({ defaultPortions: "", components: [{ stockItemId: cabeId }, { stockItemId: minyakId }] });
    assert.deepEqual([cleared.body.data.defaultPortions, cleared.body.data.standardUnitCost], [null, 0]);

    // Undoing it gives back the stock and only the value cabe had.
    const [[production]] = await db.query(
      "SELECT id FROM stock_semi_item_productions WHERE semi_item_id = ? ORDER BY id DESC LIMIT 1",
      [sambal.id]
    );
    const undone = await request("DELETE", `/api/stock-item/semi/productions/${production.id}`, { as: "admin" });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.deepEqual(await rawRow(cabeId), [100, 5000]);
    assert.deepEqual(await rawRow(minyakId), [1000, 20000]);

    // No portions left: Simpan Takaran Standar sets the COGS at once,
    // (300 x 50 + 50 x 20) / 25 = 640, and a menu's HPP follows.
    const atZero = await standard("cashier", takaran(300, 50, 25));
    assert.equal(atZero.body.message, "Takaran standar Sambal Minus disimpan. COGS jadi Rp 640 / porsi.");
    assert.equal(atZero.body.data.averageCost, 640);
    const [[category]] = await db.query("SELECT id FROM categories WHERE is_bundle = FALSE ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: category.id, name: "Ayam Sambal Minus", price: 20000, ingredients: [{ semiItemId: sambal.id, quantity: 2 }] },
    });
    assert.equal(menu.status, 201, JSON.stringify(menu.body));
    const hppOf = async () =>
      Number((await db.query("SELECT hpp_cost FROM menu_item_prices WHERE menu_item_id = ?", [menu.body.data.id]))[0][0].hpp_cost);
    assert.equal(await hppOf(), 1280);
    // A new cabe price moves the COGS and the HPP: (300 x 60 + 50 x 20) / 25 = 760.
    await request("PATCH", `/api/stock-item/${cabeId}/cogs`, { as: "admin", body: { averageCost: 60 } });
    assert.equal(Number((await db.query("SELECT unit_cost FROM stock_semi_items WHERE id = ?", [sambal.id]))[0][0].unit_cost), 760);
    assert.equal(await hppOf(), 1520);
    // A new takaran moves them too: (300 x 60 + 100 x 20) / 20 = 1.000.
    await standard("cashier", takaran(300, 100, 20));
    assert.equal(await hppOf(), 2000);
    assert.equal((await request("DELETE", `/api/menu-item/${menu.body.data.id}`, { as: "admin" })).status, 200);

    // A bahan left out of the takaran stays out: a cooking does not fill it.
    assert.deepEqual((await standard("cashier", takaran(300, 0, 25))).body.data.components.map((c) => c.quantity), [300, 0]);
    const withMinyak = await request("POST", `/api/stock-item/semi/${sambal.id}/productions`, {
      as: "cashier",
      body: { items: [{ stockItemId: cabeId, quantity: 120 }, { stockItemId: minyakId, quantity: 50 }], portionQuantity: 10 },
    });
    assert.equal(withMinyak.status, 201, JSON.stringify(withMinyak.body));
    assert.deepEqual(
      [withMinyak.body.data.components.map((c) => c.quantity), withMinyak.body.data.defaultPortions],
      [[300, 0], 25]
    );
    const [[lastCooking]] = await db.query(
      "SELECT id FROM stock_semi_item_productions WHERE semi_item_id = ? ORDER BY id DESC LIMIT 1",
      [sambal.id]
    );
    assert.equal((await request("DELETE", `/api/stock-item/semi/productions/${lastCooking.id}`, { as: "admin" })).status, 200);

    // Leave the lists as the next tests expect them.
    assert.equal((await request("DELETE", `/api/stock-item/semi/${sambal.id}`, { as: "admin" })).status, 200);
    await db.query("DELETE FROM stock_raw_items WHERE id IN (?)", [[cabeId, minyakId]]);
  });

  it("sells a menu with a pengganti of its bahan olahan (Nasi Daun Jeruk for Nasi Putih)", async () => {
    const addRaw = async (name, unit, stock, averageCost) => {
      const created = await request("POST", "/api/stock-item", {
        as: "admin",
        body: { name, category: "Bahan", unit, stock },
      });
      await request("PATCH", `/api/stock-item/${created.body.data.id}/cogs`, {
        as: "admin",
        body: { averageCost },
      });
      return created.body.data.id;
    };
    const berasId = await addRaw("Beras Pengganti", "gr", 10000, 10);
    const daunId = await addRaw("Daun Jeruk Pengganti", "gr", 1000, 50);
    const addSemi = async (name, components) => {
      const created = await request("POST", "/api/stock-item/semi", {
        as: "admin",
        body: { name, unit: "porsi", components: components.map(([stockItemId]) => ({ stockItemId })) },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const cooked = await request("POST", `/api/stock-item/semi/${created.body.data.id}/productions`, {
        as: "cashier",
        body: { items: components.map(([stockItemId, quantity]) => ({ stockItemId, quantity })), portionQuantity: 10 },
      });
      assert.equal(cooked.status, 201, JSON.stringify(cooked.body));
      return created.body.data;
    };
    // 1000 gr beras for 10 porsi: 1.000 / porsi; with 20 gr daun jeruk: 1.100.
    const putih = await addSemi("Nasi Putih Pengganti", [[berasId, 1000]]);
    const jeruk = await addSemi("Nasi Daun Jeruk Pengganti", [[berasId, 1000], [daunId, 20]]);
    const semiStock = async (id) =>
      Number((await db.query("SELECT stock FROM stock_semi_items WHERE id = ?", [id]))[0][0].stock);

    // Each menu sets the Pilihan of its bahan olahan line in Komposisi Bahan:
    // another active bahan olahan (never the line's own) and its extra price.
    const [[category]] = await db.query("SELECT id FROM categories WHERE is_bundle = FALSE ORDER BY id LIMIT 1");
    const menuBody = (substitutes) => ({
      categoryId: category.id,
      name: "Rice Bowl Pengganti",
      price: 25000,
      ingredients: [{ semiItemId: putih.id, quantity: 1, substitutes }],
    });
    const missing = await request("POST", "/api/menu-item", {
      as: "admin",
      body: menuBody([{ semiItemId: 999999, extraPrice: 0 }]),
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.message, "Ada pilihan bahan olahan yang tidak ditemukan. Muat ulang daftar bahan olahan.");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: menuBody([{ semiItemId: putih.id, extraPrice: 0 }, { semiItemId: jeruk.id, extraPrice: 2000 }]),
    });
    assert.equal(menu.status, 201, JSON.stringify(menu.body));
    const menuItemId = menu.body.data.id;
    const listed = (await request("GET", "/api/menu-item", { as: "cashier" })).body.data.find((item) => item.id === menuItemId);
    assert.equal(listed.hppCost, 1000);
    // The form gets them back as it sends them.
    assert.deepEqual(listed.ingredients.find((line) => line.semiItemId === putih.id).substitutes, [
      { semiItemId: jeruk.id, name: "Nasi Daun Jeruk Pengganti", extraPrice: 2000 },
    ]);
    assert.deepEqual(listed.ingredientChoices, [{
      semiItemId: putih.id,
      name: "Nasi Putih Pengganti",
      quantity: 1,
      unit: "porsi",
      options: [{ semiItemId: jeruk.id, name: "Nasi Daun Jeruk Pengganti", extraPrice: 2000, hppCost: 1100 }],
    }]);

    // Dipakai di menu (the ⓘ in Stok): in its recipe, or only as a pengganti.
    const semiUsage = await request("GET", "/api/stock-item/semi/usage", { as: "cashier" });
    assert.equal(semiUsage.status, 200, JSON.stringify(semiUsage.body));
    const usageOf = (id) => semiUsage.body.data.find((entry) => entry.semiItemId === id);
    assert.deepEqual(usageOf(putih.id), { semiItemId: putih.id, menus: ["Rice Bowl Pengganti"], swapMenus: [] });
    assert.deepEqual(usageOf(jeruk.id), { semiItemId: jeruk.id, menus: [], swapMenus: ["Rice Bowl Pengganti"] });
    assert.equal((await request("GET", "/api/stock-item/semi/usage")).status, 401);

    const orderBody = (quantity, ingredientSwaps) => ({
      customerDetails: { name: "Pengganti" },
      orderType: "Offline",
      orderStatus: "In Progress",
      bills: { total: 27000 * quantity, tax: 0, totalWithTax: 27000 * quantity },
      items: [{
        id: `${category.id}-${menuItemId}`,
        sourceMenuItemId: menuItemId,
        name: "Rice Bowl Pengganti",
        quantity,
        pricePerQuantity: 27000,
        price: 27000 * quantity,
        ingredientSwaps,
      }],
      paymentMethod: "Cash",
    });

    // Sold with Nasi Daun Jeruk: its portions are used and priced, Nasi Putih's are not.
    const swapped = await request("POST", "/api/order", {
      as: "cashier",
      body: orderBody(2, [{ fromSemiItemId: putih.id, toSemiItemId: jeruk.id }]),
    });
    assert.equal(swapped.status, 201, JSON.stringify(swapped.body));
    assert.deepEqual([await semiStock(putih.id), await semiStock(jeruk.id)], [10, 8]);
    const [item] = swapped.body.data.items;
    assert.equal(item.hppCost, 1100);
    assert.deepEqual(item.ingredientSwaps, [{
      fromSemiItemId: putih.id,
      toSemiItemId: jeruk.id,
      fromName: "Nasi Putih Pengganti",
      toName: "Nasi Daun Jeruk Pengganti",
      extraPrice: 2000,
    }]);
    const [costs] = await db.query(
      `SELECT c.semi_item_id, c.stock_item_name, c.quantity, c.unit_cost, c.cost
       FROM order_item_costs c JOIN order_items oi ON oi.id = c.order_item_id
       WHERE oi.order_id = ?`,
      [swapped.body.data.id]
    );
    assert.deepEqual(costs.map((row) => ({ ...row })), [
      { semi_item_id: jeruk.id, stock_item_name: "Nasi Daun Jeruk Pengganti", quantity: 1, unit_cost: 1100, cost: 1100 },
    ]);

    // Without a swap it is still Nasi Putih.
    const plain = await request("POST", "/api/order", { as: "cashier", body: orderBody(1) });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
    assert.deepEqual([await semiStock(putih.id), await semiStock(jeruk.id)], [9, 8]);
    assert.deepEqual(plain.body.data.items[0].ingredientSwaps, []);

    // A swap the menu does not offer is refused and nothing moves.
    const refused = await request("POST", "/api/order", {
      as: "cashier",
      body: orderBody(1, [{ fromSemiItemId: jeruk.id, toSemiItemId: putih.id }]),
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.message, "Pilihan bahan tidak tersedia untuk menu ini. Muat ulang menu.");
    assert.deepEqual([await semiStock(putih.id), await semiStock(jeruk.id)], [9, 8]);

    // Deleting the order gives the Nasi Daun Jeruk portions back.
    assert.equal((await request("DELETE", `/api/order/${swapped.body.data.id}`, { as: "admin" })).status, 200);
    assert.deepEqual([await semiStock(putih.id), await semiStock(jeruk.id)], [9, 10]);

    // Removing the Pilihan removes the choice from the menu.
    const removed = await request("PUT", `/api/menu-item/${menuItemId}`, { as: "admin", body: menuBody([]) });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    const unlisted = (await request("GET", "/api/menu-item", { as: "cashier" })).body.data.find((entry) => entry.id === menuItemId);
    assert.deepEqual(unlisted.ingredientChoices, []);

    // Leave the lists as the next tests expect them.
    assert.equal((await request("DELETE", `/api/order/${plain.body.data.id}`, { as: "admin" })).status, 200);
    assert.equal((await request("DELETE", `/api/menu-item/${menuItemId}`, { as: "admin" })).status, 200);
    await db.query("DELETE FROM stock_semi_item_productions WHERE semi_item_id IN (?)", [[putih.id, jeruk.id]]);
    assert.equal((await request("DELETE", `/api/stock-item/semi/${jeruk.id}`, { as: "admin" })).status, 200);
    assert.equal((await request("DELETE", `/api/stock-item/semi/${putih.id}`, { as: "admin" })).status, 200);
    await db.query("DELETE FROM stock_raw_items WHERE id IN (?)", [[berasId, daunId]]);
  });

  it("cooks bahan olahan from bahan baku and sells their portions", async () => {
    const addRaw = async (name, unit, stock, averageCost) => {
      const created = await request("POST", "/api/stock-item", {
        as: "admin",
        body: { name, category: "Bahan", unit, stock },
      });
      await request("PATCH", `/api/stock-item/${created.body.data.id}/cogs`, {
        as: "admin",
        body: { averageCost },
      });
      return created.body.data.id;
    };
    const rawRow = async (id) => {
      const [[row]] = await db.query(
        "SELECT stock, stock_value, unit_cost FROM stock_raw_items WHERE id = ?",
        [id]
      );
      return { stock: Number(row.stock), stockValue: Number(row.stock_value), unitCost: row.unit_cost };
    };
    const semiRow = async (id) => {
      const [[row]] = await db.query(
        "SELECT stock, stock_value, unit_cost, yield_quantity FROM stock_semi_items WHERE id = ?",
        [id]
      );
      return {
        stock: Number(row.stock),
        stockValue: Number(row.stock_value),
        unitCost: row.unit_cost,
        yieldQuantity: row.yield_quantity,
      };
    };
    const berasId = await addRaw("Beras Olahan", "kg", 10, 14000);

    // Nasi: 1 kg beras per recipe, one portion = 150 gr of cooked rice.
    const nasiBody = {
      name: "Nasi Olahan",
      unit: "porsi",
      portionSize: 150,
      components: [{ stockItemId: berasId, quantity: 1 }],
    };
    assert.equal(
      (await request("POST", "/api/stock-item/semi", { as: "cashier", body: nasiBody })).status,
      403
    );
    const created = await request("POST", "/api/stock-item/semi", { as: "admin", body: nasiBody });
    assert.equal(created.status, 201);
    const nasi = created.body.data;
    assert.equal(nasi.category, "Olahan");
    assert.equal(nasi.status, "HARUS MASAK");
    assert.equal(nasi.recipeCost, 14000);
    assert.deepEqual(nasi.components.map((c) => [c.name, c.quantity, c.unit, c.cost]), [
      ["Beras Olahan", 1, "kg", 14000],
    ]);
    // No portions yet: no HPP standar.
    assert.deepEqual([nasi.defaultPortions, nasi.standardUnitCost], [null, 0]);

    // Separate lists, and names unique across both tables.
    const rawList = await request("GET", "/api/stock-item", { as: "cashier" });
    assert.ok(!rawList.body.data.some((item) => item.name === "Nasi Olahan"));
    const semiList = await request("GET", "/api/stock-item/semi", { as: "cashier" });
    assert.deepEqual(semiList.body.data.map((item) => item.name), ["Nasi Olahan"]);
    const rawNameClash = await request("POST", "/api/stock-item/semi", {
      as: "admin",
      body: { ...nasiBody, name: "Beras Olahan" },
    });
    assert.equal(rawNameClash.status, 409);
    const semiNameClash = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Nasi Olahan", category: "Bahan", unit: "porsi" },
    });
    assert.equal(semiNameClash.status, 409);
    const unknownRaw = await request("POST", "/api/stock-item/semi", {
      as: "admin",
      body: { name: "Sambal Olahan", components: [{ stockItemId: 999999, quantity: 1 }] },
    });
    assert.equal(unknownRaw.status, 400, "a composition only uses existing bahan baku");

    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: {
        categoryId: category.id,
        name: "Nasi Ayam Olahan",
        price: 20000,
        hppCost: 5000,
        ingredients: [{ semiItemId: nasi.id, quantity: 1 }],
      },
    });
    const menuItemId = menu.body.data.id;
    assert.deepEqual(
      menu.body.data.ingredients.map((i) => [i.stockItemId, i.semiItemId, i.name, i.unit]),
      [[null, nasi.id, "Nasi Olahan", "porsi"]]
    );
    // recipes keeps only bahan baku; semi lines go to stock_semi_item_menus.
    const [[lineCounts]] = await db.query(
      `SELECT (SELECT COUNT(*) FROM menu_item_recipes WHERE menu_item_id = ?) AS raw_lines,
              (SELECT COUNT(*) FROM stock_semi_item_menus WHERE menu_item_id = ?) AS semi_lines`,
      [menuItemId, menuItemId]
    );
    assert.deepEqual({ ...lineCounts }, { raw_lines: 0, semi_lines: 1 });
    const menuHpp = async () => {
      const [[price]] = await db.query(
        "SELECT hpp_cost FROM menu_item_prices WHERE menu_item_id = ?",
        [menuItemId]
      );
      return Number(price.hpp_cost);
    };
    assert.equal(await menuHpp(), 5000, "manual HPP until the first cooking");

    // Catat Masak: 5 kg beras, 12.000 gr nasi / 150 gr = 80 portions.
    const cooked = await request("POST", `/api/stock-item/semi/${nasi.id}/productions`, {
      as: "cashier",
      body: { items: [{ stockItemId: berasId, quantity: 5 }], outputWeight: 12000 },
    });
    assert.equal(cooked.status, 201);
    assert.equal(cooked.body.data.lastProduction.portionQuantity, 80);
    assert.deepEqual(await semiRow(nasi.id), {
      stock: 80, stockValue: 70000, unitCost: 875, yieldQuantity: 80,
    });
    // The takaran standar (1 kg) stays; the portions it lacked come from this
    // cooking, so the HPP standar is 14.000 / 80.
    assert.deepEqual(cooked.body.data.components.map((c) => [c.quantity, c.cost]), [[1, 14000]]);
    assert.deepEqual([cooked.body.data.defaultPortions, cooked.body.data.standardUnitCost], [80, 175]);
    assert.deepEqual(await rawRow(berasId), { stock: 5, stockValue: 70000, unitCost: 14000 });
    assert.equal(await menuHpp(), 875);

    // A menu mixing both kinds keeps its line order; HPP = 2 x 875 + 5 x 10.
    const garamId = await addRaw("Garam Olahan", "gr", 1000, 10);
    const mixed = await request("POST", "/api/menu-item", {
      as: "admin",
      body: {
        categoryId: category.id,
        name: "Nasi Garam Olahan",
        price: 15000,
        ingredients: [{ semiItemId: nasi.id, quantity: 2 }, { stockItemId: garamId, quantity: 5 }],
      },
    });
    assert.deepEqual(
      mixed.body.data.ingredients.map((i) => [i.name, i.quantity]),
      [["Nasi Olahan", 2], ["Garam Olahan", 5]]
    );
    const [[mixedPrice]] = await db.query(
      "SELECT hpp_cost FROM menu_item_prices WHERE menu_item_id = ?",
      [mixed.body.data.id]
    );
    assert.equal(Number(mixedPrice.hpp_cost), 1800);

    // Catat Masak needs the bahan used, and only bahan of its composition.
    const cook = (body) =>
      request("POST", `/api/stock-item/semi/${nasi.id}/productions`, { as: "cashier", body });
    const noItems = await cook({ items: [{ stockItemId: berasId, quantity: 0 }], portionQuantity: 10 });
    assert.equal(noItems.status, 400);
    assert.equal(noItems.body.message, "Isi jumlah bahan baku yang dipakai.");
    const notComposed = await cook({ items: [{ stockItemId: garamId, quantity: 5 }], portionQuantity: 10 });
    assert.equal(notComposed.status, 400);
    assert.match(notComposed.body.message, /bukan komposisi Nasi Olahan/);
    assert.equal((await rawRow(garamId)).stock, 1000);

    // Selling uses the nasi portions, not the beras.
    const orderBody = (quantity) => ({
      customerDetails: { name: "Olahan" },
      orderType: "Offline",
      orderStatus: "In Progress",
      bills: { total: 20000 * quantity, tax: 0, totalWithTax: 20000 * quantity },
      items: [{
        id: `${category.id}-${menuItemId}`,
        sourceMenuItemId: menuItemId,
        name: "Nasi Ayam Olahan",
        quantity,
        pricePerQuantity: 20000,
        price: 20000 * quantity,
      }],
      paymentMethod: "Cash",
    });
    // Bahan olahan never block a sale (Modul 2: see the HPP pending test).
    const order = await request("POST", "/api/order", { as: "cashier", body: orderBody(2) });
    assert.equal(order.status, 201);
    assert.equal((await semiRow(nasi.id)).stock, 78);
    assert.equal((await rawRow(berasId)).stock, 5);
    const [[soldCost]] = await db.query(
      `SELECT c.stock_item_id, c.semi_item_id, c.stock_item_name, c.quantity, c.unit, c.unit_cost, c.cost
       FROM order_item_costs c
       JOIN order_items oi ON oi.id = c.order_item_id
       WHERE oi.order_id = ?`,
      [order.body.data.id]
    );
    assert.deepEqual({ ...soldCost }, {
      stock_item_id: null,
      semi_item_id: nasi.id,
      stock_item_name: "Nasi Olahan",
      quantity: 1,
      unit: "porsi",
      unit_cost: 875,
      cost: 875,
    });

    // Semi items are not bought, and items in use cannot be deleted.
    const purchase = await request("POST", "/api/shopping/purchases", {
      as: "admin",
      body: {
        requestId: "olahan-purchase-0001",
        date: "2026-10-28",
        suplierName: "Toko Olahan",
        paymentMethod: "Cash",
        items: [{ itemName: "Nasi Olahan", quantity: 10, unit: "porsi", unitPrice: 1000 }],
      },
    });
    assert.equal(purchase.status, 400);
    assert.match(purchase.body.message, /bahan olahan/);
    const deleteBeras = await request("DELETE", `/api/stock-item/${berasId}`, { as: "admin" });
    assert.equal(deleteBeras.status, 409);
    assert.match(deleteBeras.body.message, /bahan olahan: Nasi Olahan/);
    const deleteNasi = await request("DELETE", `/api/stock-item/semi/${nasi.id}`, { as: "admin" });
    assert.equal(deleteNasi.status, 409);
    assert.match(deleteNasi.body.message, /resep menu: Nasi Ayam Olahan/);

    // A new beras price: the composition follows, the portions in stock keep
    // their cost until the next cooking (moving average, as in belanja).
    await request("PATCH", `/api/stock-item/${berasId}/cogs`, {
      as: "admin",
      body: { averageCost: 16000 },
    });
    const [[component]] = await db.query(
      "SELECT cost FROM stock_semi_item_recipes WHERE semi_item_id = ?",
      [nasi.id]
    );
    assert.equal(component.cost, 16000, "the takaran standar (1 kg) at the new price");
    assert.equal((await semiRow(nasi.id)).unitCost, 875);

    // Counted directly: 1 kg, 15 portions. 68.250 + 16.000 over 93 portions.
    // Its Takaran 1 Porsi becomes the item's portion size.
    const counted = await request("POST", `/api/stock-item/semi/${nasi.id}/productions`, {
      as: "admin",
      body: { items: [{ stockItemId: berasId, quantity: 1 }], portionQuantity: 15, portionSize: 160, note: "dibagi langsung" },
    });
    assert.equal(counted.status, 201);
    assert.equal(counted.body.data.portionSize, 160);
    assert.deepEqual(await semiRow(nasi.id), {
      stock: 93, stockValue: 84250, unitCost: 906, yieldQuantity: 15,
    });
    assert.equal(await menuHpp(), 906);

    const history = await request("GET", `/api/stock-item/semi/${nasi.id}/productions`, { as: "cashier" });
    assert.deepEqual(
      history.body.data.map((p) => [p.batchQuantity, p.outputWeight, p.portionQuantity, p.cost, p.unitCost]),
      [[1, null, 15, 16000, 1067], [1, 12000, 80, 70000, 875]]
    );
    assert.deepEqual(history.body.data[1].items, [{
      stockItemId: berasId, name: "Beras Olahan", quantity: 5, unit: "kg", unitCost: 14000, cost: 70000,
    }]);

    // Undo: only the latest cooking, and only while its portions are in stock.
    const [latest, first] = history.body.data;
    assert.equal(
      (await request("DELETE", `/api/stock-item/semi/productions/${first.id}`, { as: "admin" })).status,
      409
    );
    assert.equal(
      (await request("DELETE", `/api/stock-item/semi/productions/${latest.id}`, { as: "cashier" })).status,
      403
    );
    assert.equal(
      (await request("DELETE", `/api/stock-item/semi/productions/${latest.id}`, { as: "admin" })).status,
      200
    );
    assert.deepEqual(await semiRow(nasi.id), {
      stock: 78, stockValue: 68250, unitCost: 875, yieldQuantity: 80,
    });
    assert.equal((await rawRow(berasId)).stock, 5);
    assert.equal(await menuHpp(), 875);
    const usedUp = await request("DELETE", `/api/stock-item/semi/productions/${first.id}`, { as: "admin" });
    assert.equal(usedUp.status, 409, "2 of its 80 portions were sold");

    const wasteRows = async () =>
      (await request("GET", `/api/stock-item/semi/wastes?semiItemId=${nasi.id}`, { as: "cashier" }))
        .body.data.wastes.map((w) => [w.quantity, w.cost, w.reason]);
    assert.deepEqual(await wasteRows(), []);

    // Thrown away during the day: 5 spoiled portions at Rp 875. Kasir must
    // attach a photo of them.
    const noPhoto = await request("POST", `/api/stock-item/semi/${nasi.id}/wastes`, {
      as: "cashier",
      body: { quantity: 5, reason: "Basi" },
    });
    assert.equal(noPhoto.status, 400);
    const spoiled = await request("POST", `/api/stock-item/semi/${nasi.id}/wastes`, {
      as: "cashier",
      body: wasteForm({ quantity: 5, reason: "Basi", note: "kena hujan" }),
    });
    assert.equal(spoiled.status, 201);
    assert.deepEqual([spoiled.body.data.stock, spoiled.body.data.stockValue], [73, 63875]);
    assert.deepEqual(await wasteRows(), [[5, 4375, "Basi"]]);
    const tooMany = await request("POST", `/api/stock-item/semi/${nasi.id}/wastes`, {
      as: "admin",
      body: { quantity: 74, reason: "Jatuh" },
    });
    assert.equal(tooMany.status, 409);
    const badReason = await request("POST", `/api/stock-item/semi/${nasi.id}/wastes`, {
      as: "cashier",
      body: { quantity: 1, reason: "Sisa akhir hari" },
    });
    assert.equal(badReason.status, 400, "the system writes off leftovers itself");

    // Undo: admins, latest write-off only. An admin drops 1 more (no photo
    // needed), so the spoiled ones are no longer the latest.
    const dropped = await request("POST", `/api/stock-item/semi/${nasi.id}/wastes`, {
      as: "admin",
      body: { quantity: 1, reason: "Jatuh" },
    });
    assert.equal(dropped.status, 201);
    const [droppedWaste, latestWaste] = (
      await request("GET", `/api/stock-item/semi/wastes?semiItemId=${nasi.id}`, { as: "admin" })
    ).body.data.wastes;
    assert.equal(
      (await request("DELETE", `/api/stock-item/semi/wastes/${latestWaste.id}`, { as: "admin" })).status,
      409
    );
    assert.equal(
      (await request("DELETE", `/api/stock-item/semi/wastes/${droppedWaste.id}`, { as: "admin" })).status,
      200
    );
    assert.equal(
      (await request("DELETE", `/api/stock-item/semi/wastes/${latestWaste.id}`, { as: "cashier" })).status,
      403
    );
    const [photo] = latestWaste.photos;
    assert.equal((await request("GET", photo.url, { as: "cashier" })).status, 200);
    assert.equal(
      (await request("DELETE", `/api/stock-item/semi/wastes/${latestWaste.id}`, { as: "admin" })).status,
      200
    );
    assert.deepEqual(await semiRow(nasi.id), {
      stock: 78, stockValue: 68250, unitCost: 875, yieldQuantity: 80,
    });
    assert.equal((await request("GET", photo.url, { as: "cashier" })).status, 404, "its photo goes with it");

    // Closing a past day keeps portions cooked after it (all 78 were cooked
    // today); closing today writes the leftover off and Nasi starts from 0.
    const todayDate = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
    const yesterday = new Date(`${todayDate}T00:00:00Z`);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const pastRecap = await request("POST", "/api/recap/daily", {
      as: "admin",
      body: { recapDate: yesterday.toISOString().slice(0, 10) },
    });
    assert.equal(pastRecap.status, 201);
    assert.deepEqual(pastRecap.body.data.writtenOff, []);
    assert.equal((await semiRow(nasi.id)).stock, 78);

    const todayRecap = await request("POST", "/api/recap/daily", {
      as: "admin",
      body: { recapDate: todayDate },
    });
    assert.equal(todayRecap.status, 201);
    assert.deepEqual(todayRecap.body.data.writtenOff, [
      { semiItemId: nasi.id, name: "Nasi Olahan", quantity: 78, cost: 68250 },
    ]);
    assert.deepEqual(await semiRow(nasi.id), {
      stock: 0, stockValue: 0, unitCost: 875, yieldQuantity: 80,
    });
    const todayWastes = await request("GET", `/api/stock-item/semi/wastes?from=${todayDate}&to=${todayDate}`, {
      as: "admin",
    });
    assert.deepEqual(todayWastes.body.data.wastes[0], {
      ...todayWastes.body.data.wastes[0],
      wasteDate: todayDate,
      quantity: 78,
      cost: 68250,
      reason: "Sisa akhir hari",
    });
    // Biaya Wastage of the day: the leftover only.
    assert.deepEqual(todayWastes.body.data.dailyTotals, [{ date: todayDate, cost: 68250, entries: 1 }]);

    // Items that keep (Sambal) can opt out of the daily reset. The form lists
    // the bahan only: no quantity, unit or portion size.
    const kept = await request("POST", "/api/stock-item/semi", {
      as: "admin",
      body: { name: "Sambal Olahan", resetDaily: false, components: [{ stockItemId: garamId }] },
    });
    assert.equal(kept.status, 201);
    assert.equal(kept.body.data.resetDaily, false);
    assert.equal(nasi.resetDaily, true);
    assert.deepEqual([kept.body.data.unit, kept.body.data.portionSize], ["porsi", 0]);
    assert.deepEqual(kept.body.data.components.map((c) => [c.name, c.quantity]), [["Garam Olahan", 0]]);
    // Ubah keeps the latest quantities and the portion size.
    const edited = await request("PUT", `/api/stock-item/semi/${nasi.id}`, {
      as: "admin",
      body: { name: "Nasi Olahan", components: [{ stockItemId: berasId }, { stockItemId: garamId }] },
    });
    assert.equal(edited.status, 200);
    assert.deepEqual(edited.body.data.components.map((c) => [c.name, c.quantity]), [
      ["Beras Olahan", 1],
      ["Garam Olahan", 0],
    ]);
    assert.deepEqual([edited.body.data.unit, edited.body.data.portionSize], ["porsi", 160]);
    const noBahan = await request("PUT", `/api/stock-item/semi/${nasi.id}`, {
      as: "admin",
      body: { name: "Nasi Olahan", components: [] },
    });
    assert.equal(noBahan.status, 400);
    assert.equal(noBahan.body.message, "Pilih minimal satu bahan baku.");
  });

  it("posts saldo keluar for a purchase and serves its bukti nota only to admins", async () => {
    assert.equal((await request("GET", "/api/payment-source/1/mutations", { as: "cashier" })).status, 403);
    const sources = await request("GET", "/api/payment-source", { as: "admin" });
    assert.deepEqual(sources.body.data.map((source) => source.name), ["Kasir (Tunai)", "Rekening Penjualan", "Niskala"]);
    const kasir = sources.body.data[0];
    // Sales of earlier tests already put cash into it (saldo masuk penjualan).
    const start = kasir.balance;
    const topUp = await request("POST", `/api/payment-source/${kasir.id}/mutations`, {
      as: "admin",
      body: { type: "in", amount: 100000, date: "2026-10-01", note: "Modal awal" },
    });
    assert.equal(topUp.status, 201);
    assert.equal(topUp.body.data.balance, start + 100000);

    const purchase = await request("POST", "/api/shopping/purchases", {
      as: "admin",
      body: {
        requestId: "payment-source-purchase-0001",
        date: "2026-10-02",
        suplierName: "Toko Saldo",
        paymentSourceId: kasir.id,
        items: [{ itemName: "Gula Saldo", quantity: 1000, unit: "gr", unitPrice: 15 }],
      },
    });
    assert.equal(purchase.status, 201);
    assert.equal(purchase.body.data.balance, start + 85000);
    // Newest first by when it happened, the saldo after each in that order: the
    // backdated top-up and nota sit below today's sales, with no jam (recorded
    // on a later day); sales carry their order time.
    const mutations = [];
    for (let page = 1; page === 1 || mutations.length % 20 === 0; page += 1) {
      const { body } = await request("GET", `/api/payment-source/${kasir.id}/mutations?page=${page}`, { as: "admin" });
      mutations.push(...body.data.mutations);
      if (mutations.length >= body.data.total) break;
    }
    assert.equal(mutations[0].balanceAfter, start + 85000);
    const backdated = mutations.filter((row) => row.date.startsWith("2026-10"));
    assert.deepEqual(
      backdated.map((row) => [row.date, row.time, row.amountIn, row.amountOut, row.balanceAfter, row.userName]),
      [["2026-10-02", null, 0, 15000, 85000, "admin"], ["2026-10-01", null, 100000, 0, 100000, "admin"]]
    );
    assert.equal(mutations.indexOf(backdated[0]), mutations.length - 2);
    assert.ok(mutations.slice(0, -2).every((row) => row.referenceType === "order" && /^\d{2}:\d{2}$/.test(row.time)));

    const purchaseId = purchase.body.data.id;
    const asCashier = new FormData();
    asCashier.append("files", new Blob([TINY_PNG], { type: "image/png" }), "nota.png");
    assert.equal((await request("POST", `/api/shopping/purchases/${purchaseId}/attachments`, { as: "cashier", body: asCashier })).status, 403);
    const fake = new FormData();
    fake.append("files", new Blob(["not an image at all"], { type: "image/jpeg" }), "nota.jpg");
    const rejected = await request("POST", `/api/shopping/purchases/${purchaseId}/attachments`, { as: "admin", body: fake });
    assert.equal(rejected.status, 400);
    const tooMany = new FormData();
    for (let index = 0; index < 6; index += 1) {
      tooMany.append("files", new Blob([TINY_PNG], { type: "image/png" }), `nota-${index}.png`);
    }
    assert.equal((await request("POST", `/api/shopping/purchases/${purchaseId}/attachments`, { as: "admin", body: tooMany })).status, 400);

    const form = new FormData();
    form.append("files", new Blob([TINY_PNG], { type: "image/png" }), "nota.png");
    const uploaded = await request("POST", `/api/shopping/purchases/${purchaseId}/attachments`, { as: "admin", body: form });
    assert.equal(uploaded.status, 201);
    const [attachment] = uploaded.body.data;
    assert.equal(attachment.name, "nota.png");

    const anonymous = await fetch(`${server.baseUrl}${attachment.url}`);
    assert.equal(anonymous.status, 401);
    assert.equal((await request("GET", attachment.url, { as: "cashier" })).status, 403);
    const photo = await fetch(`${server.baseUrl}${attachment.url}`, { headers: { Cookie: cookies.admin } });
    assert.equal(photo.status, 200);
    assert.equal(photo.headers.get("content-type"), "image/png");
    assert.equal(photo.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await photo.arrayBuffer()), TINY_PNG);
    // Receipts are never reachable through the public /uploads folder.
    assert.equal((await fetch(`${server.baseUrl}/uploads/../storage/purchase-receipts`)).status, 404);

    const list = await request("GET", "/api/shopping/purchases?search=Gula%20Saldo", { as: "admin" });
    assert.deepEqual(list.body.data.itemGroups[0].histories[0].attachments.map((row) => row.id), [attachment.id]);
    assert.equal(list.body.data.itemGroups[0].histories[0].paymentMethod, "Kasir (Tunai)");

    assert.equal((await request("DELETE", `/api/shopping/purchase-attachments/${attachment.id}`, { as: "cashier" })).status, 403);
    const removed = await request("DELETE", `/api/shopping/purchase-attachments/${attachment.id}`, { as: "admin" });
    assert.equal(removed.status, 200);
    assert.equal((await request("GET", attachment.url, { as: "admin" })).status, 404);
  });

  it("adds up the belanja paid from each sumber dana since a date for Dana Keluar", async () => {
    const spendingFrom = async (from) => {
      const res = await request("GET", `/api/payment-source/spending?from=${from}`, { as: "admin" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return new Map(res.body.data.map((row) => [row.paymentSourceId, row.total]));
    };
    const [kasir, rekening] = (await request("GET", "/api/payment-source", { as: "admin" })).body.data;
    const before = await spendingFrom("2026-11-15");
    const buy = (path, requestId, date, paymentSourceId, items, extra = {}) =>
      request("POST", path, {
        as: "admin",
        body: { requestId, date, suplierName: "Toko Dana", paymentSourceId, items, ...extra },
      });

    // Counted: posted notas dated from the 15th, bahan baku and barang Lainnya.
    assert.equal((await buy("/api/shopping/purchases", "dana-keluar-0001", "2026-11-15", kasir.id, [
      { itemName: "Gula Dana", quantity: 1000, unit: "gr", unitPrice: 15 },
    ])).status, 201);
    assert.equal((await buy("/api/shopping/supply-purchases", "dana-keluar-0002", "2026-11-20", rekening.id, [
      { itemName: "Lap Dana", category: "Perlengkapan", quantity: 2, unit: "pcs", unitPrice: 5000 },
    ])).status, 201);
    // Not counted: the day before, and a draft.
    assert.equal((await buy("/api/shopping/purchases", "dana-keluar-0003", "2026-11-14", kasir.id, [
      { itemName: "Gula Dana", quantity: 1000, unit: "gr", unitPrice: 15 },
    ])).status, 201);
    const draft = await buy("/api/shopping/purchases", "dana-keluar-0004", "2026-11-16", kasir.id, [
      { itemName: "Gula Dana", quantity: 1000, unit: "gr", unitPrice: 15 },
    ], { status: "draft" });
    assert.equal(draft.status, 201);

    const after = await spendingFrom("2026-11-15");
    assert.equal((after.get(kasir.id) || 0) - (before.get(kasir.id) || 0), 15000);
    assert.equal((after.get(rekening.id) || 0) - (before.get(rekening.id) || 0), 10000);

    assert.equal((await request("GET", "/api/payment-source/spending?from=2026-02-30", { as: "admin" })).status, 400);
    assert.equal((await request("GET", "/api/payment-source/spending", { as: "admin" })).status, 400);
    assert.equal((await request("GET", "/api/payment-source/spending?from=2026-12-01", { as: "cashier" })).status, 403);
    // Later tests list drafts: this one goes.
    assert.equal((await request("DELETE", `/api/shopping/purchases/${draft.body.data.id}`, { as: "admin" })).status, 200);
  });

  it("matches pemasukan and pengeluaran per rekening and month for Gap Rekening, with the real figures typed by an admin", async () => {
    const GAP = "/api/payment-source/gap";
    const [kasir, rekening, niskala] = (await request("GET", "/api/payment-source", { as: "admin" })).body.data;
    const balances = async () =>
      (await request("GET", "/api/payment-source", { as: "admin" })).body.data.map((row) => row.balance);
    const monthOf = (body, source, month) =>
      body.data.sources.find((row) => row.id === source.id).months.find((row) => row.month === month);
    const saldoBefore = await balances();

    // February and March 2026: nothing else in these tests is dated there.
    const orders = [
      ["2026-02-03 10:00:00", "Offline", "Tunai", 0, 50000, null],
      ["2026-02-04 10:00:00", "Offline", "QRIS", 1400, 198600, null],
      // A platform's order, saved as QRIS like the old ones: its payout.
      ["2026-02-05 10:00:00", "Online", "QRIS", 0, 60000, "ShopeeFood"],
      ["2026-02-06 10:00:00", "Crew", "Tunai", 0, 30000, null],
      ["2026-03-01 10:00:00", "Offline", "QRIS", 0, 40000, null],
    ];
    const orderIds = [];
    for (const [date, type, method, fee, net, platform] of orders) {
      const [inserted] = await db.query(
        `INSERT INTO orders (order_code, customer_name, order_type, order_status, order_date, subtotal, qris_fee, net_total, payment_method)
         VALUES (?, 'Uji Gap', ?, 'Completed', ?, ?, ?, ?, ?)`,
        [`GAP-${orderIds.length}`, type, date, fee + net, fee, net, method]
      );
      orderIds.push(inserted.insertId);
      if (platform) {
        await db.query("INSERT INTO order_platforms (order_id, platform_name, platform_fee) VALUES (?, ?, 0)", [inserted.insertId, platform]);
      }
    }
    const buy = (path, requestId, date, paymentSourceId, items, extra = {}) =>
      request("POST", path, {
        as: "admin",
        body: { requestId, date, suplierName: "Toko Gap", paymentSourceId, items, ...extra },
      });
    const raw = await buy("/api/shopping/purchases", "gap-rekening-0001", "2026-02-10", rekening.id, [
      { itemName: "Gula Gap", quantity: 1000, unit: "gr", unitPrice: 100 },
    ]);
    const supply = await buy("/api/shopping/supply-purchases", "gap-rekening-0002", "2026-02-11", rekening.id, [
      { itemName: "Lap Gap", category: "Perlengkapan", quantity: 1, unit: "pcs", unitPrice: 20000 },
      { itemName: "Listrik Gap", category: "Operasional", quantity: 1, unit: "pcs", unitPrice: 30000 },
    ]);
    const draft = await buy("/api/shopping/purchases", "gap-rekening-0003", "2026-02-12", rekening.id, [
      { itemName: "Gula Gap", quantity: 1000, unit: "gr", unitPrice: 15 },
    ], { status: "draft" });
    assert.deepEqual([raw.status, supply.status, draft.status], [201, 201, 201]);
    // One taken over from the sheet: its rekening is only text.
    await db.query(
      "UPDATE history_stock_raw_purchases SET payment_source_id = NULL, payment_method = 'Rekening Penjualan' WHERE id = ?",
      [raw.body.data.id]
    );

    const report = await request("GET", GAP, { as: "admin" });
    assert.equal(report.status, 200, JSON.stringify(report.body));
    // The saldo runs on from the months before.
    const opening = monthOf(report.body, rekening, "2026-01")?.expectedBalance || 0;
    const february = monthOf(report.body, rekening, "2026-02");
    assert.deepEqual(
      february.income.filter((line) => line.counted).map((line) => [line.key, line.label, line.counted, line.actual]),
      [["qris", "QRIS", 198600, null], ["shopeefood", "ShopeeFood", 60000, null]]
    );
    assert.deepEqual(february.spending, [
      { label: "Bahan Baku", amount: 100000 },
      { label: "Perlengkapan", amount: 20000 },
      { label: "Operasional", amount: 30000 },
    ]);
    assert.deepEqual(
      [february.incomeTotal, february.spendingTotal, february.gap, february.expectedBalance, february.actualBalance, february.difference],
      [258600, 150000, 108600, opening + 108600, null, null]
    );
    // The gap runs on into the next month; Konsumsi Crew brings nothing.
    assert.deepEqual([monthOf(report.body, rekening, "2026-03").gap, monthOf(report.body, rekening, "2026-03").expectedBalance], [40000, opening + 148600]);
    assert.equal(monthOf(report.body, kasir, "2026-02").incomeTotal, 50000);

    // What was really received counts instead; the real saldo shows the selisih.
    const save = (body, { month = "2026-02", as = "admin", id = rekening.id } = {}) =>
      request("PUT", `/api/payment-source/${id}/gap/${month}`, { as, body });
    const typed = await save({ income: { shopeefood: 45000 }, balance: opening + 90000 });
    assert.equal(typed.status, 200, JSON.stringify(typed.body));
    const matched = monthOf(typed.body, rekening, "2026-02");
    assert.deepEqual(
      [matched.incomeCounted, matched.incomeTotal, matched.gap, matched.actualBalance, matched.difference, matched.updatedBy !== ""],
      [258600, 243600, 93600, opening + 90000, -3600, true]
    );
    assert.equal(monthOf(typed.body, rekening, "2026-03").expectedBalance, opening + 133600);
    // 0 is a figure (nothing arrived), null empties it; the rest stays.
    assert.equal(monthOf((await save({ income: { shopeefood: 0 } })).body, rekening, "2026-02").incomeTotal, 198600);
    const cleared = monthOf((await save({ income: { shopeefood: null } })).body, rekening, "2026-02");
    assert.deepEqual([cleared.incomeTotal, cleared.actualBalance], [258600, opening + 90000]);
    // A rekening without sales takes its uang masuk by hand.
    assert.equal(monthOf((await save({ income: { manual: 5000 } }, { id: niskala.id })).body, niskala, "2026-02").gap, 5000);

    const refused = [
      [await request("GET", GAP, { as: "cashier" }), 403],
      [await save({ balance: 1 }, { as: "cashier" }), 403],
      [await save({ balance: -1 }), 400],
      [await save({ balance: "banyak" }), 400],
      [await save({ income: { bukanchannel: 1 } }), 400],
      [await save({ income: { qris: 5, bukanchannel: 1 } }), 400],
      [await save({}), 400],
      [await save({ balance: 1 }, { month: "2026-13" }), 400],
      [await save({ balance: 1 }, { month: "2999-01" }), 400],
      [await save({ balance: 1 }, { id: 999999 }), 404],
    ];
    assert.deepEqual(refused.map(([res]) => res.status), refused.map(([, status]) => status));
    const [[{ rows: kept }]] = await db.query("SELECT COUNT(*) AS `rows` FROM payment_source_actuals");
    assert.equal(kept, 2);

    // Only a report: typing real figures moves no saldo (only the two posted notas did).
    const saldoAfter = await balances();
    assert.deepEqual(saldoAfter.map((value, index) => value - saldoBefore[index]), saldoBefore.map((_, index) => (index === 1 ? -150000 : 0)));

    await db.query("DELETE FROM payment_source_actuals");
    await db.query("DELETE FROM order_platforms WHERE order_id IN (?)", [orderIds]);
    await db.query("DELETE FROM orders WHERE id IN (?)", [orderIds]);
    assert.equal((await request("DELETE", `/api/shopping/purchases/${draft.body.data.id}`, { as: "admin" })).status, 200);
  });

  it("puts the figures of the Google Sheet next to the POS with Claude, and says why they differ without changing anything", async () => {
    const GAP = "/api/payment-source/gap";
    const fake = await startFakeClaude(CLAUDE_PORT);
    const orderIds = [];
    const notas = [];
    try {
      const [kasir, rekening, niskala] = (await request("GET", "/api/payment-source", { as: "admin" })).body.data;
      const monthOf = (body, source, month = "2026-06") =>
        body.data.sources.find((row) => row.id === source.id).months.find((row) => row.month === month);
      const post = (options = {}) => request("POST", `${GAP}/match`, { as: "admin", ...options });
      const why = (month = "2026-06", as = "admin") => request("GET", `${GAP}/reasons/${month}`, { as });
      // Until the run is over, as the page does.
      const finished = async () => {
        for (let tries = 0; tries < 100; tries += 1) {
          const { body } = await request("GET", GAP, { as: "admin" });
          if (body.data.match.status !== "running") return body;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error("The run did not finish.");
      };

      for (const [date, method, net] of [["2026-06-03", "Tunai", 50000], ["2026-06-04", "QRIS", 198600]]) {
        const [inserted] = await db.query(
          `INSERT INTO orders (order_code, customer_name, order_type, order_status, order_date, subtotal, net_total, payment_method)
           VALUES (?, 'Uji Sheet', 'Offline', 'Completed', ?, ?, ?, ?)`,
          [`SHEET-${orderIds.length}`, `${date} 10:00:00`, net, net, method]
        );
        orderIds.push(inserted.insertId);
      }
      const buy = async (path, requestId, date, paymentSourceId, items) => {
        const nota = await request("POST", path, {
          as: "admin",
          body: { requestId, date, suplierName: "Toko Sheet", paymentSourceId, items },
        });
        assert.equal(nota.status, 201, JSON.stringify(nota.body));
        notas.push([path, nota.body.data.id]);
      };
      await buy("/api/shopping/purchases", "sheet-claude-0001", "2026-06-10", rekening.id, [
        { itemName: "Espresso Sheet", quantity: 1000, unit: "gr", unitPrice: 100 },
      ]);
      await buy("/api/shopping/supply-purchases", "sheet-claude-0002", "2026-06-11", kasir.id, [
        { itemName: "Listrik Sheet", category: "Operasional", quantity: 1, unit: "pcs", unitPrice: 30000 },
        { itemName: "Gaji Budi", category: "Operasional", quantity: 1, unit: "pcs", unitPrice: 70000 },
      ]);

      // Not set up yet: said, and nothing starts. Cashiers can't at all.
      const unset = await post();
      assert.equal(unset.status, 400);
      assert.match(unset.body.message, /Pengaturan → API/);
      assert.equal((await request("GET", GAP, { as: "admin" })).body.data.match.isReady, false);
      assert.equal((await post({ as: "cashier" })).status, 403);
      assert.equal((await why("2026-06", "cashier")).status, 403);
      assert.equal((await why()).status, 400);

      const integration = (body, path = "") =>
        request(path ? "POST" : "PUT", `/api/integrations/claude${path}`, { as: "admin", body });
      assert.equal((await integration({ baseUrl: "https://evil.test/sheet", apiKey: CLAUDE_KEY })).status, 400);
      const saved = await integration({ baseUrl: SHEET_LINK, apiKey: CLAUDE_KEY, isActive: true });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.ok(!JSON.stringify(saved.body).includes(CLAUDE_KEY));

      fake.state.tabs = {
        600: { name: "SUMMARY", csv: [
          ",PENGELUARAN REK CAFE JUNI,,,PENDAPATAN NISKALA COFFEE JUNI,,,PENGELUARAN TUNAI JUNI,",
          ",Keterangan,Jumlah,,Keterangan,Jumlah,,Keterangan,Jumlah",
          ',Bahan," Rp 120,000 ",,Tunai," Rp 50,000 ",,Bahan, Rp - ',
          ',Operasional," Rp 30,000 ",,QR," Rp 190,000 ",,Lain-lain, Rp - ',
          ',Total,"Rp 150,000",,Total," Rp 240,000 ",,Total, Rp - ',
          ',tunai asli," Rp 12,500 "',
        ].join("\n") },
        601: { name: "JUNI", csv: [
          ",,REKAP PENGELUARAN",
          ",NO,TANGGAL,DESKRIPSI,REKENING,,QTY,HARGA",
          ",,10/6/2026,Shopee",
          ',,,Espresso Blend 1 Kg,Penjualan,Bahan,1," Rp 120,000 "',
          ",,11/6/2026,PLN",
          ',,,Token Listrik,Penjualan,Operasional,1,"Rp30,000"',
          ",,11/6/2026,Tim",
          ',,,Gaji Budi,Cash,Operasional,1,"Rp75,000"',
          ',,,Diskon,Cash,Operasional,1,"-Rp5,000"',
        ].join("\n") },
      };
      assert.deepEqual((await integration({}, "/test")).body.data, { ok: true, message: "Tersambung: Claude dan Google Sheet." });
      const wrongKey = (await integration({ apiKey: "sk-ant-salah" }, "/test")).body.data;
      assert.deepEqual([wrongKey.ok, /ditolak/.test(wrongKey.message)], [false, true]);
      const notShared = (await integration({ baseUrl: SHEET_LINK.replaceAll("600", "999") }, "/test")).body.data;
      assert.deepEqual([notShared.ok, /akses/.test(notShared.message)], [false, true]);

      // The reasons need the figures of the sheet first.
      assert.match((await why()).body.message, /Cocokkan dengan AI/);

      // The figures come next to the POS; one that is not in the sheet is left out.
      let release;
      const held = new Promise((resolve) => (release = resolve));
      fake.state.answer = async () => {
        await held;
        return {
          tunaiAsli: 12500,
          months: [
            {
              month: "2026-06",
              semuaPengeluaran: [
                { kategori: "Bahan Baku", jumlah: 120000 },
                { kategori: "Operasional", jumlah: 30000 },
              ],
              rekening: [
                { id: kasir.id, pemasukan: [{ channel: "tunai", jumlah: 50000 }], pengeluaran: [{ kategori: "Operasional", jumlah: 0 }] },
                {
                  id: rekening.id,
                  pemasukan: [{ channel: "qris", jumlah: 190000 }],
                  pengeluaran: [
                    { kategori: "Bahan Baku", jumlah: 120000 },
                    { kategori: "Operasional", jumlah: 30000 },
                    { kategori: "Peralatan", jumlah: 777777 },
                  ],
                },
              ],
            },
          ],
        };
      };
      const started = await post();
      assert.equal(started.status, 202, JSON.stringify(started.body));
      assert.equal(started.body.data.match.status, "running");
      assert.equal((await post()).status, 409);
      release();
      const summary = await finished();
      assert.deepEqual([summary.data.match.status, summary.data.match.message, summary.data.match.isReady], ["done", "", true]);
      assert.deepEqual(monthOf(summary, rekening).sheet, {
        income: { qris: 190000 },
        spending: { "Bahan Baku": 120000, Operasional: 30000 },
        incomeTotal: 190000,
        spendingTotal: 150000,
        gap: 40000,
        isTotalFound: true,
      });
      // Over all rekening too, saying whether the sheet has the same totals.
      assert.deepEqual(summary.data.sheet, {
        cash: 12500,
        months: {
          "2026-06": { spending: { "Bahan Baku": 120000, Operasional: 30000 }, isTotalFound: true, isIncomeFound: true },
        },
      });
      assert.equal(monthOf(summary, niskala).sheet, null);
      const [asked] = fake.state.requests;
      assert.equal(asked.model, "claude-opus-5-6");
      assert.equal(asked.output_config.format.type, "json_schema");
      assert.match(asked.messages[0].content, /Rp 190,000/);

      // Kenapa?: from the orders, the notas and the sheet itself; Claude is not
      // asked and nothing is changed.
      const [[stateBefore]] = await db.query("SELECT (SELECT SUM(balance) FROM meta_data_payment_source) AS saldo, (SELECT COUNT(*) FROM payment_source_actuals) AS typed, (SELECT SUM(total) FROM history_stock_raw_purchases) AS nota");
      const reasons = await why();
      assert.equal(reasons.status, 200, JSON.stringify(reasons.body));
      const { data } = reasons.body;
      assert.equal(fake.state.requests.length, 1);
      assert.deepEqual([data.isReadable, data.isChanged], [true, false]);
      const link = (gid, range) => `https://docs.google.com/spreadsheets/d/lembarUjiGapRekening12345/edit?gid=${gid}#gid=${gid}&range=${range}`;
      assert.deepEqual(
        data.income.map((line) => [line.key, line.pos, line.sheet, line.orders, line.swapped, line.url]),
        [["tunai", 50000, 50000, 1, null, link(600, "F3")], ["qris", 198600, 190000, 1, null, link(600, "F4")]]
      );
      assert.deepEqual(
        data.spending.differences.map((row) => [row.kind, row.sheet.map((item) => item.line), row.pos.map((item) => item.name), row.url]),
        [["source", [6], ["Listrik Sheet"], link(601, "A6:I6")], ["amount", [4], ["Espresso Sheet"], link(601, "A4:I4")]]
      );
      assert.deepEqual(data.spending.differences[0].effect, [
        { sourceId: rekening.id, category: "Operasional", amount: -30000 },
        { sourceId: kasir.id, category: "Operasional", amount: 30000 },
      ]);
      // The kasir's Operasional is in the tab, but SUMMARY calls it Lain-lain and counts none.
      assert.deepEqual(
        data.spending.uncounted.map(({ sourceId, category, labels, tab, summary: counted, cell, rows }) => [sourceId, category, labels, tab, counted, cell, rows.length]),
        [[kasir.id, "Operasional", { summary: "Lain-lain", tab: "Operasional" }, 70000, 0, "I4", 2]]
      );
      // The biggest belanja of each rekening, of the sheet and of the POS, for whichever gap is a minus.
      for (const list of [data.biggest.sheet, data.biggest.pos]) {
        assert.deepEqual([...new Set(list.map((item) => item.sourceId))].sort(), [kasir.id, rekening.id].sort());
        for (const id of [kasir.id, rekening.id]) {
          const amounts = list.filter((item) => item.sourceId === id).map((item) => item.amount);
          assert.deepEqual(amounts, [...amounts].sort((a, b) => b - a));
        }
      }
      const [first] = data.biggest.sheet;
      assert.equal(first.url, link(601, `A${first.line}:I${first.line}`));
      assert.ok(!JSON.stringify([fake.state.requests, data]).includes("Budi"), "names of wages stay here");

      // Rincian: what the uang keluar went to, each barang with its row in the sheet.
      const spending = (year = "2026", as = "admin") => request("GET", `${GAP}/spending/${year}`, { as });
      assert.equal((await spending("2026", "cashier")).status, 403);
      assert.equal((await spending("26")).status, 400);
      const detail = await spending();
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      const usage = detail.body.data;
      const june = usage.months.find((row) => row.month === "2026-06");
      assert.deepEqual([usage.hasSheet, usage.message, june.isReadable, june.url], [true, null, true, link(601, "").replace("&range=", "")]);
      // A month without a tab in the sheet is no error.
      assert.deepEqual(usage.months.find((row) => row.month === "2026-05") ?? { url: null }, { month: "2026-05", url: null, isReadable: false });
      assert.deepEqual(
        usage.sheet.map((item) => [item.month, item.line, item.name, item.sourceId, item.category, item.amount, item.url]),
        [
          ["2026-06", 4, "Espresso Blend 1 Kg", rekening.id, "Bahan Baku", 120000, link(601, "A4:I4")],
          ["2026-06", 6, "Token Listrik", rekening.id, "Operasional", 30000, link(601, "A6:I6")],
          ["2026-06", 8, "Gaji", kasir.id, "Operasional", 75000, link(601, "A8:I8")],
          ["2026-06", 9, "Diskon", kasir.id, "Operasional", -5000, link(601, "A9:I9")],
        ]
      );
      const inJune = usage.pos.filter((item) => item.month === "2026-06");
      assert.deepEqual(
        inJune.map((item) => [item.name, item.sourceId, item.amount, item.nota > 0, item.sheet?.lines]),
        [
          ["Espresso Sheet", rekening.id, 100000, true, [4, 4]],
          ["Listrik Sheet", kasir.id, 30000, true, [6, 6]],
          ["Gaji", kasir.id, 70000, true, [8, 9]],
        ]
      );
      assert.equal(inJune[2].sheet.url, link(601, "A8:I9"));
      assert.equal(inJune.reduce((total, item) => total + item.amount, 0), monthOf(summary, rekening).spendingTotal + monthOf(summary, kasir).spendingTotal);
      assert.ok(!JSON.stringify(usage).includes("Budi"), "names of wages stay here");
      // A sheet that can't be read is said; the POS is still there.
      const { tabs } = fake.state;
      fake.state.tabs = { 600: tabs[600], 601: { name: "JUNI", csv: "" } };
      const changed = (await spending()).body.data;
      assert.deepEqual([changed.sheet.length, changed.months.find((row) => row.month === "2026-06").isReadable, changed.pos.length], [0, false, usage.pos.length]);
      fake.state.tabs = tabs;
      assert.equal(fake.state.requests.length, 1, "Claude is not asked");

      const [[stateAfter]] = await db.query("SELECT (SELECT SUM(balance) FROM meta_data_payment_source) AS saldo, (SELECT COUNT(*) FROM payment_source_actuals) AS typed, (SELECT SUM(total) FROM history_stock_raw_purchases) AS nota");
      assert.deepEqual(stateAfter, stateBefore);
      assert.equal((await why("2026-13")).status, 400);
      assert.equal((await why("2026-03")).status, 400);

      // Without an answer the last result stays, and the reason is said.
      fake.state.answer = () => ({ stopReason: "max_tokens" });
      assert.equal((await post()).status, 202);
      const failed = await finished();
      assert.equal(failed.data.match.status, "failed");
      assert.match(failed.data.match.message, /Coba lagi/);
      assert.equal(monthOf(failed, rekening).sheet.incomeTotal, 190000);
    } finally {
      await fake.stop();
      await db.query("DELETE FROM payment_source_actuals");
      await db.query("DELETE FROM payment_gap_matches");
      await db.query("DELETE FROM api_integrations WHERE code = 'claude'");
      if (orderIds.length) await db.query("DELETE FROM orders WHERE id IN (?)", [orderIds]);
      for (const [path, id] of notas) {
        const kind = path.includes("supply") ? "supply" : "raw";
        assert.equal((await request("DELETE", `/api/shopping/belanja-notas/${kind}/${id}`, { as: "admin" })).status, 200);
      }
    }
  });

  it("keeps the merk of each purchase line, new or chosen, for bahan baku and lainnya", async () => {
    const buy = (path, requestId, items, extra = {}) =>
      request("POST", path, {
        as: "admin",
        body: { requestId, date: "2026-10-03", suplierName: "Toko Merk", paymentMethod: "Cash", items, ...extra },
      });
    const notasOf = async (path, search) =>
      (await request("GET", `${path}/notas?search=${encodeURIComponent(search)}`, { as: "admin" })).body.data.notas;
    const merkList = async () => (await request("GET", "/api/shopping/merks", { as: "cashier" })).body.data;
    const merkNamed = async (name) => (await merkList()).find((merk) => merk.name === name);

    // A new merk is created with the nota and listed for the form.
    const first = await buy("/api/shopping/purchases", "merk-purchase-000001", [
      { itemName: "Susu Merk", merkName: "Indomilk", quantity: 1000, unit: "ml", unitPrice: 20 },
    ]);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const indomilk = (await merkList()).find((merk) => merk.name === "Indomilk");
    assert.ok(indomilk, "Indomilk is listed");

    // Another merk of the same bahan, a chosen merk, and a line without one.
    const second = await buy("/api/shopping/purchases", "merk-purchase-000002", [
      { itemName: "Susu Merk", merkName: "Ultra", quantity: 1000, unit: "ml", unitPrice: 30 },
      { itemName: "Gula Merk", merkId: indomilk.id, quantity: 500, unit: "gr", unitPrice: 10 },
      { itemName: "Garam Merk", quantity: 100, unit: "gr", unitPrice: 5 },
    ]);
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const [nota] = await notasOf("/api/shopping/purchases", "Garam Merk");
    assert.deepEqual(
      nota.items.map((item) => [item.itemName, item.merkName ?? null]),
      [["Susu Merk", "Ultra"], ["Gula Merk", "Indomilk"], ["Garam Merk", null]]
    );
    // The same name in another case is the same merk.
    const again = await buy("/api/shopping/purchases", "merk-purchase-000003", [
      { itemName: "Garam Merk", merkName: "indomilk", quantity: 100, unit: "gr", unitPrice: 5 },
    ]);
    assert.equal(again.status, 201);
    assert.equal((await merkList()).filter((merk) => merk.name.toLowerCase() === "indomilk").length, 1);

    // COGS stays one average over both merk; each purchase shows its merk.
    const perItem = (await request("GET", `/api/shopping/purchases?search=${encodeURIComponent("Susu Merk")}`, { as: "admin" })).body.data;
    const susu = perItem.itemGroups.find((group) => group.itemName === "Susu Merk");
    assert.deepEqual(
      susu.histories.map((row) => [row.merkName, row.stockAverageCost]),
      [["Ultra", 25], ["Indomilk", 20]]
    );
    assert.equal(susu.averageCost, 25);
    // The history is searched by merk too.
    assert.deepEqual((await notasOf("/api/shopping/purchases", "Ultra")).map((row) => row.id), [second.body.data.id]);

    // A merk that does not exist, or both an id and a name, saves nothing.
    for (const [requestId, line] of [
      ["merk-purchase-bad-001", { merkId: 999999 }],
      ["merk-purchase-bad-002", { merkId: indomilk.id, merkName: "Lain" }],
    ]) {
      const bad = await buy("/api/shopping/purchases", requestId, [
        { itemName: "Kopi Merk", quantity: 100, unit: "gr", unitPrice: 50, ...line },
      ]);
      assert.equal(bad.status, 400, JSON.stringify(line));
    }
    assert.equal((await notasOf("/api/shopping/purchases", "Kopi Merk")).length, 0);

    // Admins change the merk of a posted line, keep it, or drop it.
    const garam = nota.items.find((item) => item.itemName === "Garam Merk");
    const editLine = (body) =>
      request("PUT", `/api/shopping/purchase-items/${garam.id}`, {
        as: "admin",
        body: { quantity: 100, unit: "gr", unitPrice: 5, ...body },
      });
    const merkOfGaram = async () =>
      (await notasOf("/api/shopping/purchases", "Garam Merk"))
        .find((row) => row.id === nota.id)
        .items.find((item) => item.id === garam.id).merkName ?? null;
    assert.equal((await editLine({ merkName: "Refina" })).status, 200);
    assert.equal(await merkOfGaram(), "Refina");
    assert.equal((await editLine({})).status, 200);
    assert.equal(await merkOfGaram(), "Refina");
    assert.equal((await editLine({ merkId: "", merkName: "" })).status, 200);
    assert.equal(await merkOfGaram(), null);

    // A draft keeps its merk until it is posted.
    const draft = await request("POST", "/api/shopping/purchases", {
      as: "admin",
      body: {
        requestId: "merk-purchase-draft-01",
        date: "2026-10-04",
        suplierName: "Toko Merk",
        paymentMethod: "Cash",
        status: "draft",
        items: [{ itemName: "Teh Merk", merkName: "Sariwangi", quantity: 25, unit: "pcs", unitPrice: 400 }],
      },
    });
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const drafts = (await request("GET", "/api/shopping/purchases/drafts", { as: "admin" })).body.data;
    const [draftLine] = drafts.find((row) => row.id === draft.body.data.id).items;
    assert.equal(draftLine.merkName, "Sariwangi");
    // Not bought yet: a draft does not list its barang under the merk.
    assert.deepEqual((await merkNamed("Sariwangi")).rawItemIds, []);
    const posted = await request("PUT", `/api/shopping/purchases/${draft.body.data.id}`, {
      as: "admin",
      body: {
        date: "2026-10-04",
        suplierName: "Toko Merk",
        paymentMethod: "Cash",
        items: [{ itemName: "Teh Merk", merkId: draftLine.merkId, quantity: 25, unit: "pcs", unitPrice: 400 }],
      },
    });
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    assert.equal((await notasOf("/api/shopping/purchases", "Teh Merk"))[0].items[0].merkName, "Sariwangi");

    // Barang Lainnya take a merk the same way.
    const supply = await buy("/api/shopping/supply-purchases", "merk-supply-0000001", [
      { itemName: "Pulpen Merk", category: "Operasional", merkName: "Joyko", quantity: 12, unitPrice: 2000 },
    ]);
    assert.equal(supply.status, 201, JSON.stringify(supply.body));
    assert.equal((await notasOf("/api/shopping/supply-purchases", "Joyko"))[0].items[0].merkName, "Joyko");
    const supplyGroups = (await request("GET", `/api/shopping/supply-purchases?search=${encodeURIComponent("Pulpen Merk")}`, { as: "admin" })).body.data.itemGroups;
    assert.equal(supplyGroups[0].histories[0].merkName, "Joyko");

    // Each merk lists the barang it was bought for, so the form offers them first.
    const idOf = (name) => nota.items.find((item) => item.itemName === name).stockItemId;
    const ascending = (ids) => [...ids].sort((a, b) => a - b);
    assert.deepEqual(await merkNamed("Indomilk"), {
      id: indomilk.id,
      name: "Indomilk",
      rawItemIds: ascending([idOf("Susu Merk"), idOf("Gula Merk"), idOf("Garam Merk")]),
      supplyItemIds: [],
    });
    assert.deepEqual((await merkNamed("Ultra")).rawItemIds, [idOf("Susu Merk")]);
    // Dropped from its only line: no barang.
    assert.deepEqual((await merkNamed("Refina")).rawItemIds, []);
    const [teh] = (await notasOf("/api/shopping/purchases", "Teh Merk"))[0].items;
    assert.deepEqual((await merkNamed("Sariwangi")).rawItemIds, [teh.stockItemId]);
    const [pulpen] = (await notasOf("/api/shopping/supply-purchases", "Joyko"))[0].items;
    assert.deepEqual(await merkNamed("Joyko"), {
      id: pulpen.merkId,
      name: "Joyko",
      rawItemIds: [],
      supplyItemIds: [pulpen.supplyItemId],
    });
  });

  it("keeps the catatan of each purchase line through draft, posting and Ubah, for bahan baku and lainnya", async () => {
    const buy = (path, requestId, items, extra = {}) =>
      request("POST", path, {
        as: "admin",
        body: { requestId, date: "2026-10-05", suplierName: "Toko Catatan", paymentMethod: "Cash", items, ...extra },
      });
    const notasOf = async (path, search) =>
      (await request("GET", `${path}/notas?search=${encodeURIComponent(search)}`, { as: "admin" })).body.data.notas;
    const stockOf = async (name) => {
      const [[row]] = await db.query("SELECT stock, unit_cost FROM stock_raw_items WHERE name = ?", [name]);
      return row && [Number(row.stock), Number(row.unit_cost)];
    };

    // Typed with spaces, saved trimmed; a blank or missing catatan is none.
    const posted = await buy("/api/shopping/purchases", "note-purchase-0000001", [
      { itemName: "Susu Catatan", note: "  untuk   event Sabtu ", quantity: 1000, unit: "ml", unitPrice: 20 },
      { itemName: "Gula Catatan", note: "   ", quantity: 500, unit: "gr", unitPrice: 10 },
      { itemName: "Garam Catatan", quantity: 100, unit: "gr", unitPrice: 5 },
    ]);
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const [nota] = await notasOf("/api/shopping/purchases", "Toko Catatan");
    assert.deepEqual(
      nota.items.map((item) => [item.itemName, item.note ?? null]),
      [["Susu Catatan", "untuk event Sabtu"], ["Gula Catatan", null], ["Garam Catatan", null]]
    );
    // Per Item: itemNote is the barang's, note stays the nota's.
    const perItem = (await request("GET", `/api/shopping/purchases?search=${encodeURIComponent("Susu Catatan")}`, { as: "admin" })).body.data;
    const [susuRow] = perItem.itemGroups.find((group) => group.itemName === "Susu Catatan").histories;
    assert.equal(susuRow.itemNote, "untuk event Sabtu");
    assert.equal(susuRow.note, "");

    // Too long saves nothing.
    const long = await buy("/api/shopping/purchases", "note-purchase-bad-0001", [
      { itemName: "Kopi Catatan", note: "x".repeat(256), quantity: 100, unit: "gr", unitPrice: 50 },
    ]);
    assert.equal(long.status, 400);
    assert.match(long.body.message, /Catatan barang/);
    assert.equal((await notasOf("/api/shopping/purchases", "Kopi Catatan")).length, 0);

    // Ubah baris changes or clears the catatan and keeps it when not sent;
    // the catatan moves no stock or COGS.
    const garam = nota.items.find((item) => item.itemName === "Garam Catatan");
    const before = await stockOf("Garam Catatan");
    const editLine = (body) =>
      request("PUT", `/api/shopping/purchase-items/${garam.id}`, {
        as: "admin",
        body: { quantity: 100, unit: "gr", unitPrice: 5, ...body },
      });
    const noteOfGaram = async () =>
      (await notasOf("/api/shopping/purchases", "Toko Catatan"))
        .find((row) => row.id === nota.id)
        .items.find((item) => item.id === garam.id).note ?? null;
    assert.equal((await editLine({ note: "beli 2 bungkus" })).status, 200);
    assert.equal(await noteOfGaram(), "beli 2 bungkus");
    assert.equal((await editLine({})).status, 200);
    assert.equal(await noteOfGaram(), "beli 2 bungkus");
    assert.deepEqual(await stockOf("Garam Catatan"), before);
    assert.equal((await editLine({ note: "" })).status, 200);
    assert.equal(await noteOfGaram(), null);

    // A draft keeps its catatan, and Simpan & Posting keeps the one sent.
    const draft = await buy("/api/shopping/purchases", "note-purchase-draft-01", [
      { itemName: "Teh Catatan", note: "stok cadangan", quantity: 25, unit: "pcs", unitPrice: 400 },
    ], { status: "draft" });
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const drafts = (await request("GET", "/api/shopping/purchases/drafts", { as: "admin" })).body.data;
    assert.equal(drafts.find((row) => row.id === draft.body.data.id).items[0].note, "stok cadangan");
    const postedDraft = await request("PUT", `/api/shopping/purchases/${draft.body.data.id}`, {
      as: "admin",
      body: {
        date: "2026-10-05",
        suplierName: "Toko Catatan",
        paymentMethod: "Cash",
        items: [{ itemName: "Teh Catatan", note: "stok cadangan dapur", quantity: 25, unit: "pcs", unitPrice: 400 }],
      },
    });
    assert.equal(postedDraft.status, 200, JSON.stringify(postedDraft.body));
    assert.equal((await notasOf("/api/shopping/purchases", "Teh Catatan"))[0].items[0].note, "stok cadangan dapur");

    // Barang Lainnya carry a catatan the same way.
    const supply = await buy("/api/shopping/supply-purchases", "note-supply-00000001", [
      { itemName: "Pulpen Catatan", category: "Operasional", note: "untuk kasir", quantity: 12, unitPrice: 2000 },
    ]);
    assert.equal(supply.status, 201, JSON.stringify(supply.body));
    assert.equal((await notasOf("/api/shopping/supply-purchases", "Pulpen Catatan"))[0].items[0].note, "untuk kasir");
    const supplyGroups = (await request("GET", `/api/shopping/supply-purchases?search=${encodeURIComponent("Pulpen Catatan")}`, { as: "admin" })).body.data.itemGroups;
    assert.equal(supplyGroups[0].histories[0].itemNote, "untuk kasir");
    assert.equal(supplyGroups[0].histories[0].note, "");
  });

  it("rejects a second bahan baku with the same name with 409 instead of 500", async () => {
    const body = { name: "Sirup Uji", category: "Sirup", unit: "ml", stock: 0, minimumStock: 100 };
    const created = await request("POST", "/api/stock-item", { as: "admin", body });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.name, "Sirup Uji");

    const duplicate = await request("POST", "/api/stock-item", { as: "admin", body: { ...body, name: "sirup uji" } });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.message, "Bahan Sirup Uji sudah ada di Stok → Bahan Baku.");
    assert.equal((await request("POST", "/api/stock-item", { as: "cashier", body: { ...body, name: "Kasir Uji" } })).status, 403);

    // Names are saved in Title Case, however they are typed.
    const typed = await request("POST", "/api/stock-item", { as: "admin", body: { ...body, name: "  cabe MERAH   uji " } });
    assert.equal(typed.status, 201);
    assert.equal(typed.body.data.name, "Cabe Merah Uji");
    await db.query("DELETE FROM stock_raw_items WHERE id = ?", [typed.body.data.id]);
  });

  it("keeps perlengkapan apart from bahan baku and buys them on the same nota form", async () => {
    const created = await request("POST", "/api/stock-item/supply", {
      as: "admin",
      body: { name: "Blender Uji", category: "Peralatan", unit: "unit", minimumStock: 1 },
    });
    assert.equal(created.status, 201);
    assert.deepEqual(
      [created.body.data.category, created.body.data.stock, created.body.data.status],
      ["Peralatan", 0, "HARUS ORDER"]
    );
    for (const body of [
      { name: "Blender Uji", category: "Peralatan", unit: "unit" },
      { name: "Sirup Uji", category: "Perlengkapan", unit: "ml" },
    ]) {
      assert.equal((await request("POST", "/api/stock-item/supply", { as: "admin", body })).status, 409);
    }
    assert.equal((await request("POST", "/api/stock-item/supply", { as: "admin", body: { name: "X", category: "Bahan", unit: "pcs" } })).status, 400);
    assert.equal((await request("POST", "/api/stock-item/supply", { as: "cashier", body: { name: "Y", category: "Promosi", unit: "pcs" } })).status, 403);
    assert.equal((await request("POST", "/api/stock-item", { as: "admin", body: { name: "Blender Uji", category: "Alat", unit: "unit" } })).status, 409);

    const purchase = await request("POST", "/api/shopping/supply-purchases", {
      as: "admin",
      body: {
        requestId: "supply-purchase-0000001",
        date: "2026-10-29",
        suplierName: "Toko Alat",
        paymentMethod: "Cash",
        items: [
          { supplyItemId: created.body.data.id, quantity: 2, unit: "unit", unitPrice: 350000 },
          { itemName: "Brosur Uji", category: "Promosi", quantity: 500, unit: "lembar", unitPrice: 300 },
        ],
      },
    });
    assert.equal(purchase.status, 201);
    assert.equal(purchase.body.data.total, 850000);
    assert.equal((await request("POST", "/api/shopping/supply-purchases", { as: "cashier", body: {} })).status, 403);

    const supplies = await request("GET", "/api/stock-item/supply", { as: "cashier" });
    const byName = Object.fromEntries(supplies.body.data.map((item) => [item.name, item]));
    assert.deepEqual(
      [byName["Blender Uji"].stock, byName["Blender Uji"].stockValue, byName["Blender Uji"].status],
      [2, 700000, "HAMPIR HABIS"]
    );
    assert.deepEqual([byName["Brosur Uji"].category, byName["Brosur Uji"].unit, byName["Brosur Uji"].averageCost], ["Promosi", "lembar", 300]);
    const rawNames = (await request("GET", "/api/stock-item", { as: "admin" })).body.data.map((item) => item.name);
    assert.equal(rawNames.includes("Blender Uji"), false);

    const adjusted = await request("PATCH", `/api/stock-item/supply/${byName["Brosur Uji"].id}/stock`, { as: "cashier", body: { stock: 200 } });
    assert.deepEqual([adjusted.body.data.stock, adjusted.body.data.stockValue], [200, 60000]);

    const history = await request("GET", "/api/shopping/supply-purchases?search=Brosur", { as: "admin" });
    assert.deepEqual(
      [history.body.data.itemGroups[0].itemName, history.body.data.itemGroups[0].category, history.body.data.itemGroups[0].histories[0].paymentMethod],
      ["Brosur Uji", "Promosi", "Cash"]
    );

    const form = new FormData();
    form.append("files", new Blob([TINY_PNG], { type: "image/png" }), "nota-alat.png");
    const uploaded = await request("POST", `/api/shopping/supply-purchases/${purchase.body.data.id}/attachments`, { as: "admin", body: form });
    assert.equal(uploaded.status, 201);
    const [receipt] = uploaded.body.data;
    assert.match(receipt.url, /^\/api\/shopping\/supply-purchase-attachments\/\d+$/);
    assert.equal((await fetch(`${server.baseUrl}${receipt.url}`)).status, 401);
    const photo = await fetch(`${server.baseUrl}${receipt.url}`, { headers: { Cookie: cookies.admin } });
    assert.deepEqual([photo.status, photo.headers.get("content-type")], [200, "image/png"]);
    assert.equal((await request("DELETE", receipt.url, { as: "admin" })).status, 200);

    const updated = await request("PUT", `/api/stock-item/supply/${byName["Blender Uji"].id}`, {
      as: "admin",
      body: { name: "Blender Bar", category: "Peralatan", unit: "unit", minimumStock: 1 },
    });
    assert.deepEqual([updated.body.data.name, updated.body.data.stock], ["Blender Bar", 2]);
    assert.equal((await request("DELETE", `/api/stock-item/supply/${byName["Brosur Uji"].id}`, { as: "admin" })).status, 200);
    const afterDelete = await request("GET", "/api/shopping/supply-purchases?search=Brosur", { as: "admin" });
    assert.deepEqual([afterDelete.body.data.itemGroups[0].stockItemId, afterDelete.body.data.itemGroups[0].itemName], [null, "Brosur Uji"]);
  });

  it("saves a draft nota with its footer, posts it, and throws a draft away, admins only", async () => {
    const nota = {
      date: "2026-10-30",
      suplierName: "Toko Draft",
      paymentSourceId: 1,
      shippingCost: 10000,
      discountType: "amount",
      discountValue: 5000,
      taxPercent: 11,
      items: [{ itemName: "Kopi Draft", quantity: 1, unit: "kg", unitPrice: 100000 }],
    };
    // 100000 - 5000 + 10450 (PPN 11% of 95000) + 10000
    const draftBody = { ...nota, requestId: "draft-nota-0000000002", status: "draft" };
    assert.equal((await request("POST", "/api/shopping/purchases", { as: "cashier", body: draftBody })).status, 403);
    const draft = await request("POST", "/api/shopping/purchases", { as: "admin", body: draftBody });
    assert.equal(draft.status, 201);
    assert.deepEqual([draft.body.data.status, draft.body.data.total], ["draft", 115450]);
    const drafts = await request("GET", "/api/shopping/purchases/drafts", { as: "admin" });
    assert.deepEqual(
      drafts.body.data.map((row) => [row.id, row.createdBy, row.taxAmount, row.items[0].itemName]),
      [[draft.body.data.id, "admin", 10450, "Kopi Draft"]]
    );
    const stockNames = (await request("GET", "/api/stock-item", { as: "admin" })).body.data.map((item) => item.name);
    assert.equal(stockNames.includes("Kopi Draft"), false);

    const photo = new FormData();
    photo.append("files", new Blob([TINY_PNG], { type: "image/png" }), "nota-draft.png");
    const draftPhoto = await request("POST", `/api/shopping/purchases/${draft.body.data.id}/attachments`, { as: "admin", body: photo });
    assert.equal(draftPhoto.status, 201);

    const asCashier = await request("PUT", `/api/shopping/purchases/${draft.body.data.id}`, {
      as: "cashier",
      body: { ...nota, status: "posted" },
    });
    assert.equal(asCashier.status, 403);
    const balanceBefore = (await request("GET", "/api/payment-source", { as: "admin" })).body.data[0].balance;
    const posted = await request("PUT", `/api/shopping/purchases/${draft.body.data.id}`, {
      as: "admin",
      body: { ...nota, status: "posted" },
    });
    assert.equal(posted.status, 200);
    assert.deepEqual([posted.body.data.status, posted.body.data.balance], ["posted", balanceBefore - 115450]);
    const kopi = (await request("GET", "/api/stock-item", { as: "admin" })).body.data.find((item) => item.name === "Kopi Draft");
    assert.deepEqual([kopi.unit, kopi.stock, kopi.stockValue], ["kg", 1, 115450]);
    assert.deepEqual((await request("GET", "/api/shopping/purchases/drafts", { as: "admin" })).body.data, []);
    // The posted nota now shows in the Per Nota history.
    const notas = await request("GET", "/api/shopping/purchases/notas?search=Kopi%20Draft", { as: "admin" });
    assert.equal(notas.status, 200);
    assert.deepEqual(
      notas.body.data.notas.map((row) => [row.id, row.total, row.items.length]),
      [[draft.body.data.id, 115450, 1]]
    );
    assert.equal((await request("GET", "/api/shopping/supply-purchases/notas?category=Lain-lain", { as: "admin" })).status, 400);
    // The summary cards of the Belanja page.
    const summary = await request("GET", "/api/shopping/summary", { as: "admin" });
    assert.equal(summary.status, 200);
    assert.ok(summary.body.data.bahanBaku.total >= 115450 && "asetPeralatan" in summary.body.data);
    assert.equal((await request("GET", "/api/shopping/summary?from=2026-13-01", { as: "admin" })).status, 400);
    assert.equal((await request("DELETE", `/api/shopping/purchases/${draft.body.data.id}`, { as: "admin" })).status, 409);
    // Posted, it keeps its photos until an admin takes them off.
    assert.equal((await request("DELETE", draftPhoto.body.data[0].url, { as: "cashier" })).status, 403);
    assert.equal((await request("DELETE", draftPhoto.body.data[0].url, { as: "admin" })).status, 200);

    const second = await request("POST", "/api/shopping/supply-purchases", {
      as: "admin",
      body: { ...nota, requestId: "draft-nota-0000000003", status: "draft", items: [{ itemName: "Lap Draft", category: "Perlengkapan", quantity: 3, unit: "pcs", unitPrice: 5000 }] },
    });
    assert.equal(second.status, 201);
    assert.equal((await request("DELETE", `/api/shopping/supply-purchases/${second.body.data.id}`, { as: "cashier" })).status, 403);
    assert.equal((await request("DELETE", `/api/shopping/supply-purchases/${second.body.data.id}`, { as: "admin" })).status, 200);
    assert.deepEqual((await request("GET", "/api/shopping/supply-purchases/drafts", { as: "admin" })).body.data, []);
  });

  it("has no Bahan Resep flag: the column is dropped at boot and every bahan fits a recipe", async () => {
    const columns = async () =>
      (await db.query("SHOW COLUMNS FROM stock_raw_items LIKE 'is_recipe_ingredient'"))[0].length;
    assert.equal(await columns(), 0);

    // An older database still has the column, also with a bahan that was Bukan Resep.
    await db.query("ALTER TABLE stock_raw_items ADD COLUMN is_recipe_ingredient BOOLEAN NOT NULL DEFAULT TRUE AFTER is_unlimited");
    const galon = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Galon Tanpa Tanda", category: "Bahan", unit: "pcs", stock: 3 },
    });
    assert.equal(galon.status, 201);
    const id = galon.body.data.id;
    await db.query("UPDATE stock_raw_items SET is_recipe_ingredient = FALSE WHERE id = ?", [id]);
    await restartServer();
    assert.equal(await columns(), 0);

    const listed = (await request("GET", "/api/stock-item", { as: "admin" })).body.data.find((item) => item.id === id);
    assert.deepEqual([listed.name, listed.stock, "isRecipeIngredient" in listed], ["Galon Tanpa Tanda", 3, false]);
    assert.equal((await request("PATCH", `/api/stock-item/${id}/recipe-use`, { as: "admin", body: {} })).status, 404);

    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: category.id, name: "Latte Tanpa Tanda", price: 20000, ingredients: [{ stockItemId: id, quantity: 1 }] },
    });
    assert.equal(menu.status, 201);
    const semi = await request("POST", "/api/stock-item/semi", {
      as: "admin",
      body: { name: "Es Tanpa Tanda", unit: "porsi", portionSize: 1, components: [{ stockItemId: id, quantity: 1 }] },
    });
    assert.equal(semi.status, 201);
  });

  it("changes the unit of a bahan baku with its stock, COGS, recipes and purchase lines (1 galon = 19.000 ml)", async () => {
    const byName = async (name) =>
      (await request("GET", "/api/stock-item", { as: "admin" })).body.data.find((item) => item.name === name);
    const convert = (id, body, as = "admin") => request("PATCH", `/api/stock-item/${id}/unit`, { as, body });
    const buy = (requestId, item) =>
      request("POST", "/api/shopping/purchases", {
        as: "admin",
        body: { requestId, date: "2026-10-30", suplierName: "Depot Air Uji", paymentSourceId: 1, items: [item] },
      });

    // Bought by the galon (from the rekap import too): its stock unit is galon.
    assert.equal((await buy("unit-galon-000000001", { itemName: "Air Galon Uji", quantity: 2, unit: "galon", unitPrice: 8000 })).status, 201);
    const galon = await byName("Air Galon Uji");
    assert.deepEqual([galon.unit, galon.stock, galon.averageCost, galon.stockValue], ["galon", 2, 8000, 16000]);
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: category.id, name: "Es Teh Galon", price: 5000, ingredients: [{ stockItemId: galon.id, quantity: 0.5 }] },
    });
    assert.equal(menu.status, 201);
    // ml cannot be bought for a galon bahan.
    assert.equal((await buy("unit-galon-000000002", { stockItemId: galon.id, quantity: 19000, unit: "ml", unitPrice: 0.42 })).status, 400);

    assert.equal((await convert(galon.id, { unit: "ml", factor: 19000 }, "cashier")).status, 403);
    assert.equal((await convert(999999, { unit: "ml", factor: 19000 })).status, 404);
    const noFactor = await convert(galon.id, { unit: "ml" });
    assert.deepEqual([noFactor.status, noFactor.body.message], [400, "Isi konversinya: 1 galon = berapa ml?"]);
    assert.equal((await convert(galon.id, { unit: "Galon", factor: 1 })).status, 400);

    const converted = await convert(galon.id, { unit: "ml", factor: 19000 });
    assert.equal(converted.status, 200);
    assert.equal(
      converted.body.message,
      "Satuan Air Galon Uji dikonversi: 1 galon = 19.000 ml. Stok, resep, dan riwayat belanja ikut disesuaikan."
    );
    // Same worth: Rp 16.000 of water, now 38.000 ml (COGS rounds to whole rupiah).
    const { unit, stock, averageCost, stockValue } = converted.body.data;
    assert.deepEqual({ unit, stock, averageCost, stockValue }, { unit: "ml", stock: 38000, averageCost: 0, stockValue: 16000 });
    const [[recipe]] = await db.query("SELECT quantity FROM menu_item_recipes WHERE stock_item_id = ?", [galon.id]);
    assert.equal(Number(recipe.quantity), 9500);
    const [[line]] = await db.query(
      "SELECT id, quantity, unit, pack_size, stock_quantity, stock_unit, stock_unit_cost FROM history_stock_raw_purchase_items WHERE stock_item_id = ?",
      [galon.id]
    );
    assert.deepEqual(
      [Number(line.quantity), line.unit, Number(line.pack_size), Number(line.stock_quantity), line.stock_unit, line.stock_unit_cost],
      [2, "galon", 19000, 38000, "ml", 0]
    );

    // From now on the gramasi is in ml, at the harga total typed (19.000 x Rp 0,42
    // would be Rp 7.980); the old line stays editable as 1 galon isi 19.000 ml.
    const inMl = await buy("unit-galon-000000003", { stockItemId: galon.id, quantity: 19000, unit: "ml", unitPrice: 0.42, total: 8000 });
    assert.equal(inMl.status, 201, JSON.stringify(inMl.body));
    const mlLineOf = async () =>
      (await db.query("SELECT id, total, cost_total FROM history_stock_raw_purchase_items WHERE stock_item_id = ? AND unit = 'ml'", [galon.id]))[0][0];
    const mlLine = await mlLineOf();
    assert.deepEqual([Number(mlLine.total), Number(mlLine.cost_total)], [8000, 8000]);
    // Editing a line keeps its harga total too.
    const reprice = await request("PUT", `/api/shopping/purchase-items/${mlLine.id}`, {
      as: "admin",
      body: { quantity: 19000, unit: "ml", unitPrice: 0.47, total: 9000 },
    });
    assert.equal(reprice.status, 200, JSON.stringify(reprice.body));
    assert.equal(Number((await mlLineOf()).total), 9000);
    assert.equal((await byName("Air Galon Uji")).stockValue, 25000);
    const edited = await request("PUT", `/api/shopping/purchase-items/${line.id}`, {
      as: "admin",
      body: { quantity: 1, unit: "galon", unitPrice: 8000 },
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal((await byName("Air Galon Uji")).stock, 38000);

    // Back to a unit too big for the ml lines: refused, nothing changed.
    const tooBig = await convert(galon.id, { unit: "galon", factor: 1 / 19000 });
    assert.equal(tooBig.status, 400);
    assert.match(tooBig.body.message, /galon terlalu besar untuk riwayat belanja Air Galon Uji/);
    assert.equal((await byName("Air Galon Uji")).unit, "ml");

    // Units the server converts take their own factor: 2 kg = 2.000 gr.
    const gula = (
      await request("POST", "/api/stock-item", { as: "admin", body: { name: "Gula Kg Uji", category: "Bahan", unit: "kg", stock: 2, minimumStock: 1 } })
    ).body.data;
    const toGram = await convert(gula.id, { unit: "gr", factor: 5 });
    assert.equal(toGram.body.message, "Satuan Gula Kg Uji dikonversi: 1 kg = 1.000 gr. Stok, resep, dan riwayat belanja ikut disesuaikan.");
    assert.deepEqual([toGram.body.data.unit, toGram.body.data.stock, toGram.body.data.minimumStock], ["gr", 2000, 1000]);
  });

  it("Modul 2: sells bahan olahan before the Daily Prep, spreads the day's cooking cost and locks the HPP at the daily recap", async () => {
    const day = "2026-03-10";
    const quietDay = "2026-03-11";
    const addRaw = async (name, unit, averageCost) => {
      const created = await request("POST", "/api/stock-item", {
        as: "admin",
        body: { name, category: "Bahan", unit, stock: 100 },
      });
      await request("PATCH", `/api/stock-item/${created.body.data.id}/cogs`, { as: "admin", body: { averageCost } });
      return created.body.data.id;
    };
    const berasId = await addRaw("Beras Modul", "kg", 15000);
    const telurId = await addRaw("Telur Modul", "pcs", 2000);
    const nasi = (
      await request("POST", "/api/stock-item/semi", {
        as: "admin",
        body: { name: "Nasi Modul", unit: "porsi", components: [{ stockItemId: berasId, quantity: 1 }] },
      })
    ).body.data;
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const addMenu = async (name, ingredients) =>
      (await request("POST", "/api/menu-item", { as: "admin", body: { categoryId: category.id, name, price: 20000, ingredients } }))
        .body.data.id;
    const nasiTelur = await addMenu("Nasi Telur Modul", [{ semiItemId: nasi.id, quantity: 1 }, { stockItemId: telurId, quantity: 1 }]);
    const telurRebus = await addMenu("Telur Rebus Modul", [{ stockItemId: telurId, quantity: 1 }]);
    const sell = (orderDate, menuItemId, name, quantity) =>
      request("POST", "/api/order", {
        as: "cashier",
        body: {
          customerDetails: { name: "Modul 2" },
          orderType: "Online",
          orderPlatform: "GoFood",
          orderDate,
          orderStatus: "In Progress",
          bills: { total: 20000 * quantity, tax: 0, totalWithTax: 20000 * quantity },
          items: [{ id: `${category.id}-${menuItemId}`, sourceMenuItemId: menuItemId, name, quantity, pricePerQuantity: 20000, price: 20000 * quantity }],
          paymentMethod: "Cash",
        },
      });
    // [bahan, cost per portion, cost, Pending Flag, HPP of the order item]
    const linesOf = async (orderId) =>
      (
        await db.query(
          `SELECT c.stock_item_name AS name, c.unit_cost, c.cost, c.is_pending, oi.hpp_cost
           FROM order_item_costs c JOIN order_items oi ON oi.id = c.order_item_id
           WHERE oi.order_id = ? ORDER BY c.stock_item_name`,
          [orderId]
        )
      )[0].map((row) => [row.name, row.unit_cost, row.cost, Boolean(row.is_pending), Number(row.hpp_cost)]);
    const statusOf = async (orderId) => {
      const [[row]] = await db.query("SELECT hpp_status, hpp_closed_at FROM orders WHERE id = ?", [orderId]);
      return [row.hpp_status, row.hpp_closed_at !== null];
    };
    const prep = (body) =>
      request("POST", `/api/stock-item/semi/${nasi.id}/productions`, { as: "cashier", body: { producedDate: day, ...body } });

    // Sold before the kitchen cooked: no Nasi yet, the sale goes through, the
    // telur (barang standar) has its HPP and the Nasi line waits (Pending Flag).
    const first = await sell(day, nasiTelur, "Nasi Telur Modul", 2);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.data.hppStatus, "pending");
    assert.deepEqual(await linesOf(first.body.data.id), [
      ["Nasi Modul", 0, 0, true, 2000],
      ["Telur Modul", 2000, 2000, false, 2000],
    ]);
    // Only barang standar: final at the sale.
    const telurOnly = await sell(day, telurRebus, "Telur Rebus Modul", 1);
    assert.equal(telurOnly.body.data.hppStatus, "closed");
    assert.notEqual(telurOnly.body.data.hppClosedAt, null);

    // Daily Prep at the end of the shift: 5 kg beras gave 40 portions, Rp 1.875
    // each. The 2 portions sold before take that cost and, now that the stock
    // covers them (38 left), are settled: the nota is no longer pending.
    const firstPrep = await prep({ items: [{ stockItemId: berasId, quantity: 5 }], portionQuantity: 40 });
    assert.equal(firstPrep.status, 201, JSON.stringify(firstPrep.body));
    const { stock, stockValue, averageCost } = firstPrep.body.data;
    assert.deepEqual({ stock, stockValue, averageCost }, { stock: 38, stockValue: 71250, averageCost: 1875 });
    assert.deepEqual(await linesOf(first.body.data.id), [
      ["Nasi Modul", 1875, 1875, false, 3875],
      ["Telur Modul", 2000, 2000, false, 3875],
    ]);
    assert.deepEqual(await statusOf(first.body.data.id), ["closed", true]);
    // Sold with Nasi in stock: the day's cost at once, no Pending Flag.
    const later = await sell(day, nasiTelur, "Nasi Telur Modul", 1);
    assert.equal(later.body.data.hppStatus, "closed");
    assert.deepEqual((await linesOf(later.body.data.id))[0], ["Nasi Modul", 1875, 1875, false, 3875]);
    // A second cooking that day (1 kg, 10 portions) leaves settled lines as they are.
    assert.equal((await prep({ items: [{ stockItemId: berasId, quantity: 1 }], portionQuantity: 10 })).status, 201);
    assert.deepEqual((await linesOf(first.body.data.id))[0], ["Nasi Modul", 1875, 1875, false, 3875]);
    assert.deepEqual((await linesOf(later.body.data.id))[0], ["Nasi Modul", 1875, 1875, false, 3875]);
    // Metrik splits the HPP: the Nasi part (olahan) per portion, the rest standar.
    const splitOf = async (orderId) =>
      (await request("GET", `/api/order/${orderId}`, { as: "admin" })).body.data.items.map((item) => [item.hppCost, item.hppOlahan]);
    assert.deepEqual(await splitOf(first.body.data.id), [[3875, 1875]]);
    assert.deepEqual(await splitOf(telurOnly.body.data.id), [[2000, 0]]);
    const listed = (await request("GET", "/api/order", { as: "admin" })).body.data.find((order) => order.id === first.body.data.id);
    assert.deepEqual(listed.items.map((item) => item.hppOlahan), [1875]);

    // A day without Daily Prep, Nasi still in stock: final at once, at the cost it was sold with.
    const quiet = await sell(quietDay, nasiTelur, "Nasi Telur Modul", 1);
    assert.equal(quiet.body.data.hppStatus, "closed");
    const [quietNasi] = await linesOf(quiet.body.data.id);
    assert.equal(quietNasi[3], false);

    // The daily recap locks the day; nothing was left pending.
    const recap = await request("POST", "/api/recap/daily", { as: "admin", body: { recapDate: day } });
    assert.equal(recap.status, 201);
    assert.deepEqual(recap.body.data.hppClosed, { closedOrders: 0, items: [] });
    assert.deepEqual(await linesOf(first.body.data.id), [
      ["Nasi Modul", 1875, 1875, false, 3875],
      ["Telur Modul", 2000, 2000, false, 3875],
    ]);
    assert.deepEqual(await statusOf(first.body.data.id), ["closed", true]);
    assert.deepEqual(await statusOf(later.body.data.id), ["closed", true]);
    // Each line says what it is and where its cost comes from.
    const typesOf = async (orderId) =>
      (
        await db.query(
          `SELECT c.stock_item_name, c.hpp_type, c.hpp_source FROM order_item_costs c
           JOIN order_items oi ON oi.id = c.order_item_id WHERE oi.order_id = ? ORDER BY c.stock_item_name`,
          [orderId]
        )
      )[0].map((row) => [row.stock_item_name, row.hpp_type, row.hpp_source]);
    assert.deepEqual(await typesOf(first.body.data.id), [
      ["Nasi Modul", "olahan", "dapur"],
      ["Telur Modul", "standar", "penjualan"],
    ]);
    const order = await request("GET", `/api/order/${first.body.data.id}`, { as: "cashier" });
    assert.equal(order.body.data.hppStatus, "closed");
    // ...and no Daily Prep can change it any more.
    const tooLate = await prep({ items: [{ stockItemId: berasId, quantity: 1 }], portionQuantity: 10 });
    assert.equal(tooLate.status, 409);
    assert.equal(tooLate.body.message, `Hari ${day} sudah ditutup. HPP hari itu sudah dikunci.`);
    assert.equal((await prep({ items: [{ stockItemId: berasId, quantity: 1 }], portionQuantity: 1, producedDate: "2999-01-01" })).status, 400);

    const quietRecap = await request("POST", "/api/recap/daily", { as: "admin", body: { recapDate: quietDay } });
    assert.deepEqual(quietRecap.body.data.hppClosed, { closedOrders: 0, items: [] });
    assert.deepEqual(await linesOf(quiet.body.data.id), [
      ["Nasi Modul", quietNasi[1], quietNasi[2], false, quietNasi[4]],
      ["Telur Modul", 2000, 2000, false, quietNasi[4]],
    ]);
    assert.deepEqual(await statusOf(quiet.body.data.id), ["closed", true]);
    // No Daily Prep that day: the olahan line kept its cost at the sale (fallback).
    assert.deepEqual((await typesOf(quiet.body.data.id))[0], ["Nasi Modul", "olahan", "penjualan"]);

    // Sold with no Nasi cooked (stock below 0): pending until the recap locks
    // it at the cost it was sold with; the next day starts from 0.
    const semiStock = async () => Number((await db.query("SELECT stock FROM stock_semi_items WHERE id = ?", [nasi.id]))[0][0].stock);
    assert.equal(await semiStock(), 0, "the day's leftover was written off");
    const short = await sell("2026-03-12", nasiTelur, "Nasi Telur Modul", 3);
    assert.equal(short.status, 201);
    assert.equal(short.body.data.hppStatus, "pending");
    assert.equal(await semiStock(), -3);
    const shortRecap = await request("POST", "/api/recap/daily", { as: "admin", body: { recapDate: "2026-03-12" } });
    assert.deepEqual(shortRecap.body.data.writtenOff, []);
    assert.equal(shortRecap.body.data.hppClosed.closedOrders, 1);
    assert.deepEqual(await statusOf(short.body.data.id), ["closed", true]);
    assert.equal(await semiStock(), 0);

    // Adding the columns types the lines already sold (olahan: a bahan olahan).
    await db.query("ALTER TABLE order_item_costs DROP COLUMN hpp_source, DROP COLUMN hpp_type");
    await restartServer();
    assert.deepEqual(await typesOf(first.body.data.id), [
      ["Nasi Modul", "olahan", "penjualan"],
      ["Telur Modul", "standar", "penjualan"],
    ]);
  });

  it("closes each business day by itself at 00:00: HPP locked, Nasi reset, once", async () => {
    const { autoCloseDays } = require("../../src/modules/recaps/dayClosing");
    const day = "2026-05-20";
    const raw = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Beras Tutup", category: "Bahan", unit: "kg", stock: 100 },
    });
    await request("PATCH", `/api/stock-item/${raw.body.data.id}/cogs`, { as: "admin", body: { averageCost: 10000 } });
    const nasi = (
      await request("POST", "/api/stock-item/semi", {
        as: "admin",
        body: { name: "Nasi Tutup", unit: "porsi", components: [{ stockItemId: raw.body.data.id, quantity: 1 }] },
      })
    ).body.data;
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menuItemId = (
      await request("POST", "/api/menu-item", {
        as: "admin",
        body: { categoryId: category.id, name: "Nasi Putih Tutup", price: 5000, ingredients: [{ semiItemId: nasi.id, quantity: 1 }] },
      })
    ).body.data.id;
    const sell = async (orderDate, quantity) =>
      (
        await request("POST", "/api/order", {
          as: "cashier",
          body: {
            customerDetails: { name: "Tutup Hari" },
            orderType: "Online",
            orderPlatform: "GoFood",
            orderDate,
            orderStatus: "In Progress",
            bills: { total: 5000 * quantity, tax: 0, totalWithTax: 5000 * quantity },
            items: [{ id: `${category.id}-${menuItemId}`, sourceMenuItemId: menuItemId, name: "Nasi Putih Tutup", quantity, pricePerQuantity: 5000, price: 5000 * quantity }],
            paymentMethod: "Cash",
          },
        })
      ).body.data.id;
    const hppOf = async (orderId) => {
      const [[row]] = await db.query(
        `SELECT o.hpp_status, c.unit_cost, c.is_pending
         FROM orders o JOIN order_items oi ON oi.order_id = o.id JOIN order_item_costs c ON c.order_item_id = oi.id
         WHERE o.id = ?`,
        [orderId]
      );
      return [row.hpp_status, row.unit_cost, Boolean(row.is_pending)];
    };
    const prep = (producedDate) =>
      request("POST", `/api/stock-item/semi/${nasi.id}/productions`, {
        as: "cashier",
        body: { items: [{ stockItemId: raw.body.data.id, quantity: 1 }], portionQuantity: 10, producedDate },
      });

    // Sold before the Daily Prep (pending), then cooked: Rp 10.000 / 10
    // portions, and the stock covers them again, so they are settled.
    const sold = await sell(day, 3);
    assert.equal((await hppOf(sold))[2], true);
    assert.equal((await prep(day)).status, 201);
    assert.deepEqual(await hppOf(sold), ["closed", 1000, false]);
    // An online order booked on an older day, more than the 7 portions left.
    const late = await sell("2026-05-10", 9);
    assert.deepEqual(await hppOf(late), ["pending", 1000, true]);

    // 20 May, 23:30: the 20th is still open.
    const early = await autoCloseDays(db, { now: new Date("2026-05-20T23:30:00+07:00") });
    assert.equal(early.day, "2026-05-19");
    assert.equal(early.lateOrders, 1, "the older day's nota is locked");
    assert.deepEqual(await hppOf(late), ["closed", 1000, false]);
    assert.equal((await prep(day)).status, 201, "the 20th still takes Daily Prep");
    // Sold with Nasi in stock: final at once.
    const ready = await sell(day, 1);
    assert.deepEqual(await hppOf(ready), ["closed", 1000, false]);

    // 21 May, 00:00: the 20th closes, nothing pending. Its leftover is reset:
    // closing the 19th set the Nasi below 0 back to 0, then 10 cooked - 1 sold.
    const closing = await autoCloseDays(db, { now: new Date("2026-05-21T00:00:00+07:00") });
    assert.equal(closing.day, day);
    assert.equal(closing.firstClose, true);
    assert.equal(closing.hppClosed.closedOrders, 0);
    assert.deepEqual(
      closing.writtenOff.filter((item) => item.name === "Nasi Tutup").map((item) => [item.quantity, item.cost]),
      [[9, 9000]]
    );
    const [[row]] = await db.query("SELECT source FROM business_day_closings WHERE business_date = ?", [day]);
    assert.equal(row.source, "auto");
    const refused = await prep(day);
    assert.deepEqual([refused.status, refused.body.message], [409, `Hari ${day} sudah ditutup. HPP hari itu sudah dikunci.`]);

    // Once: running again, or saving the day's recap later, closes nothing more.
    const again = await autoCloseDays(db, { now: new Date("2026-05-21T06:00:00+07:00") });
    assert.deepEqual([again.firstClose, again.hppClosed.closedOrders, again.writtenOff], [false, 0, []]);
    const recap = await request("POST", "/api/recap/daily", { as: "admin", body: { recapDate: day } });
    assert.equal(recap.status, 201);
    assert.deepEqual([recap.body.data.writtenOff, recap.body.data.hppClosed.closedOrders], [[], 0]);
  });

  it("sorts categories into the Best Seller tabs: from their name until an admin sets them", async () => {
    const categories = async () =>
      (await request("GET", "/api/category?includeInactive=true", { as: "admin" })).body.data;
    const groupOf = (list, name) => list.find((category) => category.name === name)?.bestSellerGroup;
    const before = await categories();
    assert.deepEqual(
      ["Black Coffee", "Non-Coffee", "Main Course", "Snack", "Roti", "Catering", "Add Ons"].map((name) => groupOf(before, name)),
      ["Minuman", "Minuman", "Makanan", "Snack", "Snack", null, null]
    );
    const id = (name) => before.find((category) => category.name === name).id;

    const save = (as, groups) => request("PUT", "/api/category/best-seller-groups", { as, body: { groups } });
    assert.equal((await save("cashier", { Makanan: [id("Snack")] })).status, 403);
    const twice = await save("admin", { Makanan: [id("Snack")], Snack: [id("Snack")] });
    assert.deepEqual([twice.status, twice.body.message], [400, "Satu kategori hanya bisa masuk satu kolom."]);
    assert.equal((await save("admin", { Dessert: [id("Snack")] })).status, 400);
    assert.equal((await save("admin", { Makanan: [987654321] })).status, 400);
    assert.equal(groupOf(await categories(), "Snack"), "Snack", "a refused save changes nothing");

    // Saved: what the admin chose, every other category out of Best Seller.
    const saved = await save("admin", { Makanan: [id("Main Course"), id("Snack")], Minuman: [id("Black Coffee")], Snack: [id("Roti")] });
    assert.equal(saved.status, 200);
    const after = await categories();
    assert.deepEqual(
      ["Main Course", "Snack", "Black Coffee", "Roti", "Non-Coffee", "Catering"].map((name) => groupOf(after, name)),
      ["Makanan", "Makanan", "Minuman", "Snack", null, null]
    );
    // Menus carry it for the Home tabs.
    const menus = (await request("GET", "/api/menu-item", { as: "cashier" })).body.data;
    const rotiMenu = menus.find((menu) => menu.categoryId === id("Roti"));
    assert.equal(rotiMenu.category.bestSellerGroup, "Snack");

    // A category added later starts from its name again.
    const added = await request("POST", "/api/category", { as: "admin", body: { name: "Iced Tea Uji" } });
    assert.equal(added.body.data.bestSellerGroup, "Minuman");
    await request("DELETE", `/api/category/${added.body.data.id}`, { as: "admin" });
    await db.query("UPDATE categories SET best_seller_group = NULL");
  });

  it("Tambah Bahan adds a bahan without stock and brings a hidden bahan back by name", async () => {
    const added = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Cabe Rawit Uji", category: "Bahan Makanan", unit: "gr", stock: 0, minimumStock: 100 },
    });
    assert.equal(added.status, 201);
    assert.equal(added.body.data.stock, 0);
    assert.equal(added.body.data.averageCost, 0);

    const duplicate = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "cabe rawit uji", category: "Umum", unit: "gr" },
    });
    assert.equal(duplicate.status, 409);

    // A hidden bahan keeps its unit, stock and COGS; the form sets the rest.
    await db.query(
      `INSERT INTO stock_raw_items (name, category, unit, stock, minimum_stock, unit_cost, stock_value, is_active)
       VALUES ('Beras Uji', 'Makanan', 'kg', 15, 0, 4333, 65000, FALSE)`
    );
    const hiddenList = (await request("GET", "/api/stock-item", { as: "admin" })).body.data;
    assert.ok(!hiddenList.some((item) => item.name === "Beras Uji"));

    const back = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Beras Uji", category: "Bahan Makanan", unit: "gr", stock: 0, minimumStock: 5 },
    });
    assert.equal(back.status, 200);
    assert.equal(back.body.message, "Beras Uji diaktifkan lagi (satuan kg).");
    assert.deepEqual(
      [back.body.data.unit, back.body.data.stock, back.body.data.averageCost, back.body.data.stockValue],
      ["kg", 15, 4333, 65000]
    );
    assert.deepEqual(
      [back.body.data.category, back.body.data.minimumStock, back.body.data.isActive],
      ["Bahan Makanan", 5, true]
    );
    const list = (await request("GET", "/api/stock-item", { as: "admin" })).body.data;
    assert.ok(list.some((item) => item.name === "Beras Uji"));

    for (const item of [added.body.data, back.body.data]) {
      assert.equal((await request("DELETE", `/api/stock-item/${item.id}`, { as: "admin" })).status, 200);
    }
  });

  it("shows each bahan baku's Terakhir Dipakai and its Riwayat Pakai, the stock left each day worked back from today", async (t) => {
    // Earlier tests closed today with a daily recap, which refuses new orders:
    // it steps aside for this test and comes back after.
    const [todayRecaps] = await db.query("SELECT id FROM daily_recaps WHERE recap_date = CURDATE()");
    const recapIds = todayRecaps.map((row) => row.id);
    if (recapIds.length) {
      await db.query("UPDATE daily_recaps SET recap_date = DATE_SUB(recap_date, INTERVAL 40 YEAR) WHERE id IN (?)", [recapIds]);
    }
    t.after(async () => {
      if (recapIds.length) {
        await db.query("UPDATE daily_recaps SET recap_date = DATE_ADD(recap_date, INTERVAL 40 YEAR) WHERE id IN (?)", [recapIds]);
      }
    });
    const daysAgo = async (days) =>
      (await db.query("SELECT DATE_FORMAT(CURDATE() - INTERVAL ? DAY, '%Y-%m-%d') AS day", [days]))[0][0].day;
    const [today, d1, d2, d3] = await Promise.all([0, 1, 2, 3].map(daysAgo));

    const created = await request("POST", "/api/stock-item", {
      as: "admin",
      body: { name: "Kopi Riwayat", category: "Bahan", unit: "gr", stock: 1000 },
    });
    const kopiId = created.body.data.id;
    const stockOf = async () => Number((await db.query("SELECT stock FROM stock_raw_items WHERE id = ?", [kopiId]))[0][0].stock);
    // COGS per gr from now on, so each use's rupiah is known.
    const setCogs = async (averageCost) =>
      assert.equal((await request("PATCH", `/api/stock-item/${kopiId}/cogs`, { as: "admin", body: { averageCost } })).status, 200);
    const buy = async (requestId, items) => {
      const made = await request("POST", "/api/shopping/purchases", {
        as: "admin",
        body: { requestId, date: today, suplierName: "Toko Riwayat", paymentMethod: "Cash", items },
      });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const [[nota]] = await db.query(
        "SELECT p.id, i.id AS line_id FROM history_stock_raw_purchases p JOIN history_stock_raw_purchase_items i ON i.purchase_id = p.id WHERE p.request_id = ? AND i.stock_item_id = ?",
        [requestId, kopiId]
      );
      return nota;
    };
    // Moves what happened now back by some days, as if it happened then.
    const shiftNota = async (id, days) => {
      await db.query(
        "UPDATE history_stock_raw_purchases SET posted_at = DATE_SUB(posted_at, INTERVAL ? DAY), created_at = DATE_SUB(created_at, INTERVAL ? DAY) WHERE id = ?",
        [days, days, id]
      );
      await db.query("UPDATE history_stock_raw_purchase_item_logs SET created_at = DATE_SUB(created_at, INTERVAL ? DAY) WHERE purchase_id = ?", [days, id]);
    };
    const [[category]] = await db.query("SELECT id FROM categories ORDER BY id LIMIT 1");
    const menu = await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: category.id, name: "Espresso Riwayat", price: 15000, ingredients: [{ stockItemId: kopiId, quantity: 18 }] },
    });
    const sell = async (quantity, days = 0) => {
      const sold = await request("POST", "/api/order", {
        as: "cashier",
        body: {
          customerDetails: { name: "Riwayat" },
          orderType: "Offline",
          orderStatus: "In Progress",
          bills: { total: 15000 * quantity, tax: 0, totalWithTax: 15000 * quantity },
          items: [{
            id: `${category.id}-${menu.body.data.id}`,
            sourceMenuItemId: menu.body.data.id,
            name: "Espresso Riwayat",
            quantity,
            pricePerQuantity: 15000,
            price: 15000 * quantity,
          }],
          paymentMethod: "Cash",
        },
      });
      assert.equal(sold.status, 201, JSON.stringify(sold.body));
      await db.query("UPDATE orders SET order_date = DATE_SUB(order_date, INTERVAL ? DAY) WHERE id = ?", [days, sold.body.data.id]);
    };

    // 4 days ago a nota of 500 gr; 3 days ago a nota of 50 gr (deleted
    // today), a sale of 18 gr and a cooking of 100 gr; 2 days ago a sale of
    // 36 gr; yesterday a nota of 200 gr (made 300 gr today) and no use; today
    // a sale of 18 gr and a Stock Opname 28 gr kurang.
    await shiftNota((await buy("riwayat-pakai-0001", [{ itemName: "Kopi Riwayat", quantity: 500, unit: "gr", unitPrice: 100 }])).id, 4);
    const notaC = await buy("riwayat-pakai-0002", [
      { itemName: "Kopi Riwayat", quantity: 50, unit: "gr", unitPrice: 100 },
      { itemName: "Gula Riwayat", quantity: 50, unit: "gr", unitPrice: 20 },
    ]);
    await shiftNota(notaC.id, 3);
    await setCogs(50);
    await sell(1, 3);
    const sirup = await request("POST", "/api/stock-item/semi", {
      as: "admin",
      body: { name: "Kopi Olahan Riwayat", unit: "porsi", components: [{ stockItemId: kopiId, quantity: 100 }] },
    });
    assert.equal(sirup.status, 201, JSON.stringify(sirup.body));
    const cooked = await request("POST", `/api/stock-item/semi/${sirup.body.data.id}/productions`, {
      as: "cashier",
      body: { items: [{ stockItemId: kopiId, quantity: 100 }], portionQuantity: 5 },
    });
    assert.equal(cooked.status, 201, JSON.stringify(cooked.body));
    await db.query(
      "UPDATE stock_semi_item_productions SET produced_at = DATE_SUB(produced_at, INTERVAL 3 DAY) WHERE semi_item_id = ?",
      [sirup.body.data.id]
    );
    await sell(2, 2);
    const notaB = await buy("riwayat-pakai-0003", [{ itemName: "Kopi Riwayat", quantity: 200, unit: "gr", unitPrice: 100 }]);
    await shiftNota(notaB.id, 1);
    const edited = await request("PUT", `/api/shopping/purchase-items/${notaB.line_id}`, {
      as: "admin",
      body: { quantity: 300, unit: "gr", unitPrice: 100 },
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal((await request("DELETE", `/api/shopping/purchase-items/${notaC.line_id}`, { as: "admin" })).status, 200);
    await setCogs(60);
    await sell(1);
    const counted = await request("POST", "/api/stock-item/opnames", {
      as: "cashier",
      body: { kind: "raw", counts: [{ itemId: kopiId, actualStock: 1600 }] },
    });
    assert.equal(counted.status, 201, JSON.stringify(counted.body));
    assert.equal(await stockOf(), 1600);

    const lastUsed = await request("GET", "/api/stock-item/usage/last", { as: "cashier" });
    assert.equal(lastUsed.status, 200, JSON.stringify(lastUsed.body));
    assert.deepEqual(lastUsed.body.data.find((row) => row.stockItemId === kopiId), { stockItemId: kopiId, date: today, quantity: 18 });
    const [[gula]] = await db.query("SELECT id FROM stock_raw_items WHERE name = 'Gula Riwayat'");
    assert.equal(lastUsed.body.data.some((row) => row.stockItemId === gula.id), false);

    const historyOf = async (id) => {
      const res = await request("GET", `/api/stock-item/${id}/usage-history`, { as: "cashier" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.data;
    };
    // Stock at the end of each day: 1000 + 500 (4 days ago) + 50 - 18 - 100
    // = 1432; - 36 = 1396; then + 200 yesterday, and today + 100 - 50 - 18 - 28 = 1600.
    // Its rupiah at the COGS of the time: Rp 50 / gr, then Rp 60 / gr today.
    assert.deepEqual(await historyOf(kopiId), {
      stockItemId: kopiId,
      name: "Kopi Riwayat",
      unit: "gr",
      stock: 1600,
      isUnlimited: false,
      history: [
        { date: today, quantity: 18, cost: 1080, stockAfter: 1600 },
        { date: d2, quantity: 36, cost: 1800, stockAfter: 1396 },
        { date: d3, quantity: 118, cost: 5900, stockAfter: 1432 },
      ],
    });
    assert.equal((await historyOf(kopiId)).history.some((row) => row.date === d1), false);
    assert.deepEqual((await historyOf(gula.id)).history, []);

    // Shown in the bahan's unit now.
    const toKg = await request("PUT", `/api/stock-item/${kopiId}`, {
      as: "admin",
      body: { name: "Kopi Riwayat", category: "Bahan", unit: "kg" },
    });
    assert.equal(toKg.status, 200, JSON.stringify(toKg.body));
    assert.deepEqual((await historyOf(kopiId)).history, [
      { date: today, quantity: 0.018, cost: 1080, stockAfter: 1.6 },
      { date: d2, quantity: 0.036, cost: 1800, stockAfter: 1.396 },
      { date: d3, quantity: 0.118, cost: 5900, stockAfter: 1.432 },
    ]);

    assert.equal((await request("GET", "/api/stock-item/99999999/usage-history", { as: "cashier" })).status, 404);
    assert.equal((await request("GET", "/api/stock-item/usage/last")).status, 401);
    assert.equal((await request("GET", `/api/stock-item/${kopiId}/usage-history`)).status, 401);
  });

  it("keeps a rekap belanja line (Masuk Stok NULL) out of the stock when it is shown, edited or deleted", async () => {
    const add = async (body) => {
      const made = await request("POST", "/api/stock-item", { as: "admin", body: { category: "Bahan", ...body } });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return made.body.data.id;
    };
    const seladaId = await add({ name: "Selada Rekap", unit: "pcs", stock: 5 });
    const gulaId = await add({ name: "Gula Rekap", unit: "gr", stock: 0 });
    const stockOf = async (id) => {
      const [[row]] = await db.query("SELECT unit, stock, stock_value, unit_cost FROM stock_raw_items WHERE id = ?", [id]);
      return [row.unit, Number(row.stock), Number(row.stock_value), Number(row.unit_cost)];
    };
    const seladaBefore = await stockOf(seladaId);
    const made = await request("POST", "/api/shopping/purchases", {
      as: "admin",
      body: {
        requestId: "rekap-null-stock-0001",
        date: "2026-12-08",
        suplierName: "Pasar Rekap",
        paymentSourceId: 1,
        shippingCost: 2000,
        items: [
          { stockItemId: seladaId, quantity: 1, unit: "pcs", unitPrice: 10000 },
          { stockItemId: gulaId, quantity: 200, unit: "gr", unitPrice: 50 },
        ],
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const [[seladaLine], [gulaLine]] = (
      await db.query("SELECT * FROM history_stock_raw_purchase_items WHERE purchase_id = ? ORDER BY id", [made.body.data.id])
    )[0].map((row) => [row]);
    // As the rekap import records it: spending only, the stock as it was.
    await db.query("UPDATE history_stock_raw_purchase_items SET stock_quantity = NULL WHERE id = ?", [seladaLine.id]);
    await db.query("UPDATE stock_raw_items SET stock = ?, stock_value = ?, unit_cost = ? WHERE id = ?", [...seladaBefore.slice(1), seladaId]);

    const notas = await request("GET", "/api/shopping/purchases/notas?search=Pasar%20Rekap", { as: "admin" });
    assert.deepEqual(notas.body.data.notas[0].items.map((row) => [row.itemName, row.stockQuantity]), [["Selada Rekap", null], ["Gula Rekap", 200]]);
    const perItem = (await request("GET", "/api/shopping/purchases?search=Selada%20Rekap", { as: "admin" })).body.data;
    assert.equal(perItem.itemGroups[0].histories[0].stockQuantity, null);

    // A regular line still needs its satuan; a rekap line may keep none.
    const noUnit = await request("PUT", `/api/shopping/purchase-items/${gulaLine.id}`, {
      as: "admin",
      body: { quantity: 200, unit: "", unitPrice: 50 },
    });
    assert.equal(noUnit.status, 400);
    assert.match(noUnit.body.message, /Satuan wajib diisi/);
    const noGramasi = await request("PUT", `/api/shopping/purchase-items/${gulaLine.id}`, {
      as: "admin",
      body: { quantity: 0, unit: "gr", unitPrice: 10000, total: 10000 },
    });
    assert.equal(noGramasi.status, 400);
    assert.match(noGramasi.body.message, /Qty tidak valid/);

    const gulaBefore = await stockOf(gulaId);
    const edited = await request("PUT", `/api/shopping/purchase-items/${seladaLine.id}`, {
      as: "admin",
      body: { quantity: 2, unit: "", unitPrice: 6000, total: 12000 },
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.deepEqual(await stockOf(seladaId), seladaBefore);
    const [[afterEdit]] = await db.query("SELECT quantity, unit, total, stock_quantity FROM history_stock_raw_purchase_items WHERE id = ?", [seladaLine.id]);
    assert.deepEqual([Number(afterEdit.quantity), afterEdit.unit, Number(afterEdit.total), afterEdit.stock_quantity], [2, "pcs", 12000, null]);
    // Its larger share of the ongkir comes off the gula line, whose stock value follows.
    const [[gulaAfter]] = await db.query("SELECT cost_total FROM history_stock_raw_purchase_items WHERE id = ?", [gulaLine.id]);
    assert.equal(Number(gulaAfter.cost_total) < Number(gulaLine.cost_total), true);
    assert.deepEqual(await stockOf(gulaId), [
      "gr",
      gulaBefore[1],
      Math.round((gulaBefore[2] + Number(gulaAfter.cost_total) - Number(gulaLine.cost_total)) * 100) / 100,
      Math.round((gulaBefore[2] + Number(gulaAfter.cost_total) - Number(gulaLine.cost_total)) / gulaBefore[1]),
    ]);

    // Its gramasi not known: 0, the harga satuan its total.
    const unknown = await request("PUT", `/api/shopping/purchase-items/${seladaLine.id}`, {
      as: "admin",
      body: { quantity: 0, unit: "", unitPrice: 12000, total: 12000 },
    });
    assert.equal(unknown.status, 200, JSON.stringify(unknown.body));
    assert.deepEqual(
      [unknown.body.data.quantity, unknown.body.data.unit, unknown.body.data.unitPrice, unknown.body.data.total, unknown.body.data.stockQuantity],
      [0, "pcs", 12000, 12000, null]
    );
    assert.deepEqual(await stockOf(seladaId), seladaBefore);

    // gr on a bahan counted in pcs weighs it, except from a rekap line.
    const weighed = await request("PUT", `/api/shopping/purchase-items/${seladaLine.id}`, {
      as: "admin",
      body: { quantity: 250, unit: "gr", unitPrice: 48, total: 12000 },
    });
    assert.equal(weighed.status, 200, JSON.stringify(weighed.body));
    assert.deepEqual(await stockOf(seladaId), seladaBefore);
    assert.equal(weighed.body.data.stockQuantity, null);

    const balanceBefore = (await request("GET", "/api/payment-source", { as: "admin" })).body.data[0].balance;
    const removed = await request("DELETE", `/api/shopping/purchase-items/${seladaLine.id}`, { as: "admin" });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(await stockOf(seladaId), seladaBefore);
    const balanceAfter = (await request("GET", "/api/payment-source", { as: "admin" })).body.data[0].balance;
    assert.equal(balanceAfter - balanceBefore, 12000);
  });

  it("uses the Dine In / Take Away bahan by the order's kind, for HPP and stock", async (t) => {
    // Today may be closed by an earlier test's daily recap: it steps aside.
    const [todayRecaps] = await db.query("SELECT id FROM daily_recaps WHERE recap_date = CURDATE()");
    const recapIds = todayRecaps.map((row) => row.id);
    if (recapIds.length) {
      await db.query("UPDATE daily_recaps SET recap_date = DATE_SUB(recap_date, INTERVAL 40 YEAR) WHERE id IN (?)", [recapIds]);
    }
    t.after(async () => {
      if (recapIds.length) {
        await db.query("UPDATE daily_recaps SET recap_date = DATE_ADD(recap_date, INTERVAL 40 YEAR) WHERE id IN (?)", [recapIds]);
      }
    });
    const category = (await request("POST", "/api/category", { as: "admin", body: { name: "Kemasan Cat", icon: "x" } })).body.data;
    const stockId = async (name, unitCost) => {
      const [result] = await db.query(
        `INSERT INTO stock_raw_items (name, category, unit, stock, minimum_stock, unit_cost, stock_value, is_active)
         VALUES (?, 'Packaging', 'pcs', 100, 0, ?, ?, TRUE)`,
        [name, unitCost, unitCost * 100]
      );
      return result.insertId;
    };
    const kopi = await stockId("Kopi Kemasan Uji", 100);
    const plastikDine = await stockId("Plastik Dine Uji", 50);
    const plastikTa = await stockId("Plastik TA Uji", 300);
    const box = await stockId("Box TA Uji", 500);
    const stockOf = async (id) => Number((await db.query("SELECT stock FROM stock_raw_items WHERE id = ?", [id]))[0][0].stock);

    const created = await request("POST", "/api/menu-item", {
      as: "admin",
      body: {
        categoryId: category.id,
        name: "Kopi Kemasan",
        price: 20000,
        ingredients: [
          { stockItemId: kopi, quantity: 10 },
          { stockItemId: plastikDine, quantity: 1, appliesTo: "dine_in" },
          { stockItemId: plastikTa, quantity: 1, appliesTo: "take_away" },
          // The same bahan in two lists is two lines.
          { stockItemId: kopi, quantity: 2, appliesTo: "take_away" },
        ],
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const menu = created.body.data;
    const menuNow = async () =>
      (await request("GET", "/api/menu-item?includeUnavailable=true", { as: "admin" })).body.data.find((item) => item.id === menu.id);
    let listed = await menuNow();
    // Dine In 10 x 100 + 50; Take Away 10 x 100 + 300 + 2 x 100.
    assert.deepEqual([listed.hppCost, listed.hppCostTakeAway], [1050, 1500]);
    assert.deepEqual(
      listed.ingredients.map((line) => [line.stockItemId, line.appliesTo, line.quantity]),
      [[kopi, "semua", 10], [plastikDine, "dine_in", 1], [plastikTa, "take_away", 1], [kopi, "take_away", 2]]
    );

    const orderOf = (extra, quantity = 1) =>
      request("POST", "/api/order", {
        as: "cashier",
        body: {
          customerDetails: { name: "Kemasan", phone: "0812" },
          orderType: "Offline",
          orderStatus: "In Progress",
          bills: { total: 20000 * quantity, tax: 0, totalWithTax: 20000 * quantity },
          items: [{
            id: `${category.id}-${menu.id}`,
            sourceMenuItemId: menu.id,
            name: menu.name,
            quantity,
            pricePerQuantity: 20000,
            price: 20000 * quantity,
          }],
          paymentMethod: "Tunai",
          ...extra,
        },
      });

    const dineIn = await orderOf({ serviceType: "Dine In" }, 2);
    assert.equal(dineIn.status, 201, JSON.stringify(dineIn.body));
    assert.equal(dineIn.body.data.items[0].hppCost, 1050);
    assert.deepEqual(
      [await stockOf(kopi), await stockOf(plastikDine), await stockOf(plastikTa)],
      [80, 98, 100]
    );

    const takeAway = await orderOf({ serviceType: "Take Away" });
    assert.equal(takeAway.status, 201, JSON.stringify(takeAway.body));
    assert.equal(takeAway.body.data.items[0].hppCost, 1500);
    assert.deepEqual(
      [await stockOf(kopi), await stockOf(plastikDine), await stockOf(plastikTa)],
      [68, 98, 99]
    );
    const [costLines] = await db.query(
      `SELECT c.stock_item_id, c.cost FROM order_item_costs c
       JOIN order_items oi ON oi.id = c.order_item_id
       WHERE oi.order_id = ? ORDER BY c.id`,
      [takeAway.body.data._id ?? takeAway.body.data.id]
    );
    assert.deepEqual(costLines.map((line) => [line.stock_item_id, line.cost]), [[kopi, 1000], [plastikTa, 300], [kopi, 200]]);

    // Deleting it returns what it took.
    const removed = await request("DELETE", `/api/order/${takeAway.body.data._id ?? takeAway.body.data.id}`, { as: "admin" });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual([await stockOf(kopi), await stockOf(plastikTa)], [80, 100]);

    // Tambah ke banyak menu: once per menu and list; admins only.
    const other = (await request("POST", "/api/menu-item", {
      as: "admin",
      body: { categoryId: category.id, name: "Teh Kemasan", price: 10000, ingredients: [{ stockItemId: kopi, quantity: 1 }] },
    })).body.data;
    const bulk = (as, body) => request("POST", "/api/menu-item/service-lines", { as, body });
    const body = { stockItemId: box, quantity: 1, appliesTo: "take_away", menuItemIds: [menu.id, other.id] };
    assert.equal((await bulk("cashier", body)).status, 403);
    assert.equal((await bulk("admin", { ...body, appliesTo: "bungkus" })).status, 400);
    assert.equal((await bulk("admin", { ...body, menuItemIds: [] })).status, 400);
    const first = await bulk("admin", body);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.data, { added: [menu.id, other.id], skipped: [] });
    const again = await bulk("admin", { ...body, menuItemIds: [menu.id] });
    assert.deepEqual(again.body.data, { added: [], skipped: [menu.id] });
    listed = await menuNow();
    assert.deepEqual([listed.hppCost, listed.hppCostTakeAway], [1050, 2000]);
    assert.equal(listed.ingredients.at(-1).stockItemId, box);
  });
});
