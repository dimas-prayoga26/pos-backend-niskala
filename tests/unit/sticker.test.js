const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { printStickerOf } = require("../../src/modules/categories/sticker");
const { normalizeServiceType } = require("../../src/modules/orders/order.validation");

describe("Stiker cup of a category", () => {
  const fromName = (name, isBundle = false) => printStickerOf({ value: null, name, isBundle });

  it("goes to drinks made at the bar until an admin sets it", () => {
    assert.deepEqual(
      ["Black Coffee", "Hot White Coffee", "Non-Coffee", "Tea Based", "Matcha Series"].map((name) => fromName(name)),
      [true, true, true, true, true]
    );
    // Bottled and canned drinks, food, add-ons, catering and promo packages get none.
    assert.deepEqual(
      ["Minuman Botol", "Minuman Kaleng", "Rice Bowl", "Snack", "Add Ons", "Catering"].map((name) => fromName(name)),
      [false, false, false, false, false, false]
    );
    assert.equal(fromName("PROMO Kopi", true), false);
  });

  it("keeps what the admin chose", () => {
    assert.equal(printStickerOf({ value: 1, name: "Rice Bowl" }), true);
    assert.equal(printStickerOf({ value: 0, name: "Black Coffee" }), false);
  });
});

describe("Dine In / Take Away of an order", () => {
  it("is asked of Offline orders only", () => {
    assert.equal(normalizeServiceType("Take Away", "Offline"), "Take Away");
    assert.equal(normalizeServiceType("dine in", "Offline"), "Dine In");
    assert.equal(normalizeServiceType("take-away", "Offline"), "Take Away");
    assert.equal(normalizeServiceType("", "Offline"), null);
    assert.equal(normalizeServiceType(undefined, "Offline"), null);
    assert.equal(normalizeServiceType("Take Away", "Online"), null);
    assert.equal(normalizeServiceType("Dine In", "Crew"), null);
  });

  it("refuses anything else", () => {
    assert.throws(() => normalizeServiceType("Delivery", "Offline"), /Dine In atau Take Away/);
  });
});
