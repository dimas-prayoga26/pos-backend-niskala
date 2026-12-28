const test = require("node:test");
const assert = require("node:assert/strict");
const { findNotaSource } = require("../../src/modules/paymentSources/paymentSource.gap");
const { incomeOf, moneyOf } = require("../../src/modules/paymentSources/paymentSource.orderIncome");

const SOURCES = [
  { id: 1, name: "Uang Tunai (Kasir)", role: "cash" },
  { id: 2, name: "Rek. Penjualan (Mandiri)", role: "sales" },
  { id: 3, name: "Rek. Perusahaan Niskala", role: null },
  { id: 4, name: "Rek. Perusahaan RNB", role: null },
];
const sourceOf = (method, id = null) =>
  findNotaSource(SOURCES, { payment_source_id: id, payment_method: method })?.id ?? null;

test("a nota without a source id is paid from the source its text names", () => {
  assert.equal(sourceOf("Rek. Perusahaan Niskala"), 3);
  assert.equal(sourceOf("RNB"), 4);
  // Names the sources had before, and the rekap sheet's words.
  assert.equal(sourceOf("Rekening Penjualan"), 2);
  assert.equal(sourceOf("Kasir (Tunai)"), 1);
  assert.equal(sourceOf("Cash"), 1);
  // The id wins over an old name.
  assert.equal(sourceOf("Kasir (Tunai)", 2), 2);
});

test("a nota of an unknown rekening is given to none", () => {
  assert.equal(sourceOf("Transfer BCA"), null);
  assert.equal(sourceOf(""), null);
  assert.equal(sourceOf(null), null);
});

test("an order before the ledger's first day still has its money, but posts none", () => {
  const order = { order_type: "Offline", order_day: "2026-09-10", payment_method: "QRIS", net_total: "99300.00", qris_fee: "700.00" };
  assert.deepEqual(moneyOf(order), { role: "sales", cents: 9930000 });
  assert.equal(incomeOf(order), null);
  assert.deepEqual(incomeOf({ ...order, order_day: "2026-12-01" }), { role: "sales", cents: 9930000 });
  assert.equal(moneyOf({ ...order, order_type: "Crew" }), null);
});
