const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { buildMenuSections, sectionOf } = require("../../src/modules/public/menuSections.service");

const category = (name, extra = {}) => ({ name, isBundle: false, bestSellerGroup: null, ...extra });

let nextId = 1;
const menu = (name, categoryName, { category: categoryExtra, ...extra } = {}) => ({
  id: nextId++,
  name,
  category: category(categoryName, categoryExtra),
  regularPrice: 20000,
  discountPercent: 0,
  imagePath: `/uploads/menu/${name.toLowerCase().replace(/\s+/g, "-")}.jpg`,
  hppCost: 5000,
  isBundle: false,
  isLoyaltyPromo: false,
  ...extra,
});

const namesBySection = (sections) =>
  Object.fromEntries(sections.map((section) => [section.slug, section.menus.map((item) => item.name)]));

describe("website menu sections", () => {
  it("puts the POS categories in the five website sections by name", () => {
    const sectionsOf = (names) => names.map((name) => sectionOf(category(name)));

    assert.deepEqual(sectionsOf(["Black Coffee", "White Coffee", "Kopi Susu"]), ["coffee", "coffee", "coffee"]);
    assert.deepEqual(sectionsOf(["Non-Coffee", "Matcha Series", "Tea Based"]), [
      "non-coffee",
      "non-coffee",
      "non-coffee",
    ]);
    assert.deepEqual(sectionsOf(["Nasi Goreng", "Rice Bowl"]), ["main-course", "main-course"]);
    assert.deepEqual(sectionsOf(["Snack", "Roti"]), ["snack-bakery", "snack-bakery"]);
    assert.deepEqual(sectionsOf(["Minuman Botol", "Minuman Kaleng"]), ["ready-to-drink", "ready-to-drink"]);
    assert.deepEqual(sectionsOf(["Catering", "Add Ons"]), [null, null]);
    assert.equal(sectionOf(category("PROMO", { isBundle: true })), null);
  });

  it("follows the Best Seller tab for a category whose name says nothing", () => {
    assert.equal(sectionOf(category("Signature", { bestSellerGroup: "Makanan" })), "main-course");
    assert.equal(sectionOf(category("Signature", { bestSellerGroup: "Minuman" })), "non-coffee");
    assert.equal(sectionOf(category("Signature", { bestSellerGroup: "Snack" })), "snack-bakery");
    assert.equal(sectionOf(category("Signature", { bestSellerGroup: null })), null);
  });

  it("returns every section in the website order; without sales, menus in the POS order", () => {
    const sections = buildMenuSections(
      [
        menu("Americano", "Black Coffee"),
        menu("Aren Latte", "White Coffee"),
        menu("Matcha Latte", "Matcha Series"),
        menu("Chicken Katsu Rice Bowl", "Rice Bowl"),
        menu("Cireng", "Snack"),
        menu("Roti Kukus Pandan Coklat", "Roti"),
        menu("Sprite", "Minuman Kaleng"),
        menu("Nasi Kotak", "Catering"),
        menu("Extra Shot", "Add Ons"),
        menu("Paket Hemat", "PROMO", { isBundle: true, category: { isBundle: true } }),
        menu("Kopi Gratis", "Black Coffee", { isLoyaltyPromo: true }),
      ],
      { baseUrl: "https://api.example.com" }
    );

    assert.deepEqual(
      sections.map(({ slug, name }) => [slug, name]),
      [
        ["coffee", "Coffee"],
        ["non-coffee", "Non Coffee"],
        ["main-course", "Main Course"],
        ["snack-bakery", "Snack & Bakery"],
        ["ready-to-drink", "Ready to Drink"],
      ]
    );
    assert.deepEqual(namesBySection(sections), {
      coffee: ["Americano", "Aren Latte"],
      "non-coffee": ["Matcha Latte"],
      "main-course": ["Chicken Katsu Rice Bowl"],
      "snack-bakery": ["Cireng", "Roti Kukus Pandan Coklat"],
      "ready-to-drink": ["Sprite"],
    });
  });

  it("keeps the top 5 of each section by quantity sold, a menu and its Hot copy together", () => {
    const coffees = ["Americano", "Aren Latte", "Hot Aren Latte", "Cappuccino", "Cafe Latte", "Montblanc", "Signature"].map(
      (name) => menu(name, "White Coffee")
    );
    const idOf = (name) => coffees.find((item) => item.name === name).id;
    const salesRows = [
      { menuItemId: idOf("Cappuccino"), name: "Cappuccino", quantity: 30 },
      { menuItemId: idOf("Aren Latte"), name: "Aren Latte", quantity: 20 },
      { menuItemId: idOf("Hot Aren Latte"), name: "Hot Aren Latte", quantity: 15 },
      // A line of a menu since remade: counted by its name.
      { menuItemId: 9999, name: " signature ", quantity: 25 },
      { menuItemId: null, name: "Kopi Lama", quantity: 99 },
    ];

    const [coffee] = buildMenuSections(coffees, { salesRows });

    assert.deepEqual(
      coffee.menus.map((item) => [item.rank, item.name]),
      [
        [1, "Aren Latte"],
        [2, "Cappuccino"],
        [3, "Signature"],
        // Never sold: filled up in the POS order.
        [4, "Americano"],
        [5, "Cafe Latte"],
      ]
    );
    assert.equal(buildMenuSections(coffees, { salesRows, limit: 2 })[0].menus.length, 2);
  });

  it("shows a menu and its Hot copy once, with the description either one has", () => {
    const [coffee] = buildMenuSections([
      menu("Hot Aren Latte", "White Coffee", { description: "Gula aren, espresso, susu." }),
      menu("Aren Latte", "White Coffee"),
      menu("Montblanc", "Black Coffee"),
      menu("Hot Long Black", "Black Coffee"),
    ]);

    assert.deepEqual(
      coffee.menus.map((item) => [item.name, item.description]),
      [
        ["Aren Latte", "Gula aren, espresso, susu."],
        ["Montblanc", null],
        ["Hot Long Black", null],
      ]
    );
  });

  it("gives only the rank, id, name, description and discounted price", () => {
    const [, nonCoffee] = buildMenuSections([
      menu("Matcha Latte", "Matcha Series", { discountPercent: 10, description: "Matcha dan susu." }),
      menu("Thai Tea", "Tea Based"),
    ]);

    assert.deepEqual(nonCoffee.menus, [
      { rank: 1, id: nonCoffee.menus[0].id, name: "Matcha Latte", description: "Matcha dan susu.", price: 18000 },
      { rank: 2, id: nonCoffee.menus[1].id, name: "Thai Tea", description: null, price: 20000 },
    ]);
    assert.doesNotMatch(JSON.stringify(nonCoffee), /hpp|cost|recipe|ingredient|quantity|sold|image|uploads/i);
  });
});
