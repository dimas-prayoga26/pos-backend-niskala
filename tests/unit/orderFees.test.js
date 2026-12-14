const test = require("node:test");
const assert = require("node:assert/strict");
const { qrisFeeOf } = require("../../src/modules/orders/order.fees");

const fee = (overrides) =>
  qrisFeeOf({ orderType: "Offline", paymentMethod: "QRIS", amount: 294000, dateKey: "2026-12-09", ...overrides });

test("QRIS pays 0.7% of the whole amount above Rp100.000", () => {
  assert.equal(fee(), 2058);
  assert.equal(fee({ amount: 100001 }), 700.01);
});

test("QRIS up to Rp100.000 is free from October 2026, not before", () => {
  assert.equal(fee({ amount: 100000 }), 0);
  assert.equal(fee({ amount: 46000 }), 0);
  assert.equal(fee({ amount: 46000, dateKey: "2026-09-30" }), 322);
});

test("cash, online and free orders pay no QRIS fee", () => {
  assert.equal(fee({ paymentMethod: "Tunai" }), 0);
  assert.equal(fee({ orderType: "Online" }), 0);
  assert.equal(fee({ paymentMethod: "Crew", amount: 0 }), 0);
  assert.equal(fee({ paymentMethod: "Non Tunai (QRIS)" }), 2058);
});
