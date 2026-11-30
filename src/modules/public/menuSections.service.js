// The website's menu in its five sections. A POS category falls in a section
// by its name; one whose name says nothing follows its Best Seller tab
// (Pengaturan → Best Seller). Catering, add-ons, Kategori Promo and loyalty
// rewards stay out. Only menus on sale, with their name, price and photo;
// how many were sold stays here.
const { pool } = require("../../infrastructure/database/pool");
const MenuItem = require("../menu/menu.repository");

const SECTIONS = [
  { slug: "coffee", name: "Coffee" },
  { slug: "non-coffee", name: "Non Coffee" },
  { slug: "main-course", name: "Main Course" },
  { slug: "snack-bakery", name: "Snack & Bakery" },
  { slug: "ready-to-drink", name: "Ready to Drink" },
];

const HIDDEN_NAMES = /catering|add.?ons?|topping|tambahan|extra/i;
const READY_TO_DRINK_NAMES = /botol|bottle|kaleng|\bcans?\b|ready.?to.?drink|\brtd\b/i;
const NOT_COFFEE_NAMES = /non.?(coffee|kopi)/i;
const COFFEE_NAMES = /coffee|kopi|espresso/i;
const NON_COFFEE_NAMES =
  /non.?(coffee|kopi)|matcha|\btea\b|\bteh\b|choco|coklat|cokelat|milk|susu|juice|\bjus\b|soda|smoothie|minuman|beverage|drink/i;
const SNACK_NAMES = /snack|roti|bakery|bread|pastry|cake|\bkue\b|dessert|cemilan|camilan|ringan|gorengan|toast/i;
const MAIN_COURSE_NAMES = /nasi|rice|bowl|\bmie\b|noodle|pasta|main|makanan|ayam|chicken|beef/i;
const SECTION_OF_GROUP = { Minuman: "non-coffee", Makanan: "main-course", Snack: "snack-bakery" };

// category: the menu's category as menu.repository maps it.
const sectionOf = (category) => {
  if (!category || category.isBundle) return null;
  const name = String(category.name || "");
  if (HIDDEN_NAMES.test(name)) return null;
  if (READY_TO_DRINK_NAMES.test(name)) return "ready-to-drink";
  if (COFFEE_NAMES.test(name) && !NOT_COFFEE_NAMES.test(name)) return "coffee";
  if (NON_COFFEE_NAMES.test(name)) return "non-coffee";
  if (SNACK_NAMES.test(name)) return "snack-bakery";
  if (MAIN_COURSE_NAMES.test(name)) return "main-course";
  return SECTION_OF_GROUP[category.bestSellerGroup] || null;
};

// "Hot Aren Latte" is the hot copy of "Aren Latte" (a category named Hot
// holds copies under the same names): one menu on the website, hot: true.
const HOT_PREFIX = /^hot\s+/i;
const isHotCopy = (menu) => HOT_PREFIX.test(String(menu.name || "").trim()) || /\bhot\b/i.test(menu.category?.name || "");
const menuKeyOf = (name) => String(name || "").trim().replace(HOT_PREFIX, "").toLowerCase();

// Free crew meals say nothing about what customers like.
const EXCLUDED_ORDER_TYPES = ["Crew"];

const toImageUrl = (imagePath, baseUrl) => {
  if (!imagePath) return null;
  if (/^https?:\/\//i.test(imagePath)) return imagePath;
  return `${baseUrl}${imagePath.startsWith("/") ? "" : "/"}${imagePath}`;
};

// Same rule as the cashier's menu card: the price less its discount percent.
const finalPriceOf = (price, discountPercent) => {
  if (price === null || price === undefined) return null;
  return discountPercent ? Math.round((price * (100 - discountPercent)) / 100) : price;
};

// Quantity sold per order line menu (id, else name), every sale since the
// POS went live.
const findSales = async () => {
  // A loyalty reward (line key loyalty-...) is given free, not sold.
  const [rows] = await pool.query(
    `SELECT oi.menu_item_id, oi.name, SUM(oi.quantity) AS quantity
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     WHERE o.order_type NOT IN (?)
       AND (oi.item_key IS NULL OR oi.item_key NOT LIKE 'loyalty-%')
     GROUP BY oi.menu_item_id, oi.name`,
    [EXCLUDED_ORDER_TYPES]
  );
  return rows.map((row) => ({
    menuItemId: row.menu_item_id,
    name: row.name,
    quantity: Number(row.quantity) || 0,
  }));
};

const toPublicMenu = (menu, hot, baseUrl) => ({
  id: menu.id,
  name: menu.name,
  category: menu.category.name,
  price: finalPriceOf(menu.regularPrice, Number(menu.discountPercent) || 0),
  imageUrl: toImageUrl(menu.imagePath, baseUrl),
  hot,
});

// The top menus of each section: quantity sold, a menu and its Hot copy
// counted together; ties, and menus never sold, in the POS order (a section
// with fewer best sellers is filled up). Every section is returned, in the
// website's order.
// menuItems: sellable menus in the POS order; salesRows: [{ menuItemId,
// name, quantity }] (see findSales).
const buildMenuSections = (menuItems, { baseUrl = "", salesRows = [], limit = 5 } = {}) => {
  const entriesBySection = new Map(SECTIONS.map(({ slug }) => [slug, new Map()]));
  const entryByMenuId = new Map();
  const entryByName = new Map();

  menuItems.forEach((menu) => {
    if (menu.isLoyaltyPromo || menu.isBundle) return;
    const slug = sectionOf(menu.category);
    if (!slug) return;

    const entries = entriesBySection.get(slug);
    const key = menuKeyOf(menu.name);
    const entry = entries.get(key) || { main: null, hot: null, quantity: 0, order: entries.size };
    const copy = isHotCopy(menu) ? "hot" : "main";
    if (!entry[copy]) entry[copy] = menu;
    entries.set(key, entry);
    entryByMenuId.set(Number(menu.id), entry);
    const name = String(menu.name || "").trim().toLowerCase();
    if (!entryByName.has(name)) entryByName.set(name, entry);
  });

  // An order line of a menu since deleted or remade counts by its name.
  salesRows.forEach((row) => {
    const entry =
      (row.menuItemId != null && entryByMenuId.get(Number(row.menuItemId))) ||
      entryByName.get(String(row.name || "").trim().toLowerCase());
    if (entry) entry.quantity += Number(row.quantity) || 0;
  });

  return SECTIONS.map(({ slug, name }) => ({
    slug,
    name,
    menus: [...entriesBySection.get(slug).values()]
      .sort((first, second) => second.quantity - first.quantity || first.order - second.order)
      .slice(0, limit)
      .map(({ main, hot }, index) => ({ rank: index + 1, ...toPublicMenu(main || hot, Boolean(hot), baseUrl) })),
  }));
};

// The website may be busy: menus and sales are read from the database once
// a minute at most.
const CACHE_MS = 60 * 1000;
let cachedMenus = null;
let cachedSales = null;

const findMenuItems = async () => {
  if (!cachedMenus || cachedMenus.expiresAt <= Date.now()) {
    cachedMenus = { menuItems: await MenuItem.findAll(), expiresAt: Date.now() + CACHE_MS };
  }
  return cachedMenus.menuItems;
};

const findSalesRows = async () => {
  if (!cachedSales || cachedSales.expiresAt <= Date.now()) {
    cachedSales = { salesRows: await findSales(), expiresAt: Date.now() + CACHE_MS };
  }
  return cachedSales.salesRows;
};

// One section by its slug (null: none such), limit menus in it.
const findMenuSection = async (slug, { baseUrl = "", limit = 5 } = {}) => {
  if (!SECTIONS.some((section) => section.slug === slug)) return null;
  const [menuItems, salesRows] = await Promise.all([findMenuItems(), findSalesRows()]);
  return buildMenuSections(menuItems, { baseUrl, salesRows, limit }).find((section) => section.slug === slug);
};

module.exports = { SECTIONS, buildMenuSections, finalPriceOf, findMenuSection, sectionOf, toImageUrl };
