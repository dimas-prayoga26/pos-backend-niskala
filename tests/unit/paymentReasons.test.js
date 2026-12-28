const test = require("node:test");
const assert = require("node:assert/strict");
const { cellName, linkTo, parseAmount } = require("../../src/infrastructure/googleSheets/googleSheet");
const { combinationOf, doubles, filledUntil, findDifferences, findSwap } = require("../../src/modules/paymentSources/paymentSource.reasons");
const { readMonthRows, readSummaryTables } = require("../../src/modules/paymentSources/paymentSource.sheetTables");

const SOURCES = [
  { id: 1, name: "Uang Tunai (Kasir)", role: "cash" },
  { id: 2, name: "Rek. Penjualan (Mandiri)", role: "sales" },
  { id: 3, name: "Rek. Perusahaan Niskala", role: null },
];
let line = 0;
const row = (group, name, amount, { date = "2026-11-10", sourceId = 2, category = "Bahan Baku" } = {}) => ({
  line: (line += 1), group, date, store: "Shopee", name, sourceId, category, amount,
});
const item = (nota, name, amount, { date = "2026-11-10", sourceId = 2, category = "Bahan Baku" } = {}) => ({
  ref: `P${(line += 1)}`, nota, date, store: "Shopee", name, sourceId, category, amount,
});
const brief = (differences) =>
  differences.map(({ kind, effect, sheet, pos }) => [
    kind, effect.map((part) => [part.sourceId, part.amount]), sheet.map(({ name }) => name), pos.map(({ name }) => name),
  ]);

test("an amount is read however the sheet writes it", () => {
  const written = [" Rp 1,297,851 ", "2.300.000", "6692459.5", "-Rp10,137", "Rp -", "Rp -2,000", "14000", "0"];
  assert.deepEqual(written.map(parseAmount), [1297851, 2300000, 6692460, -10137, 0, -2000, 14000, 0]);
  assert.deepEqual(["", null, "Bahan", "3 pcs", "-"].map(parseAmount), [null, null, null, null, 0]);
});

test("a link opens the tab with the cell selected", () => {
  assert.deepEqual([cellName(23, 6), cellName(1, 0), cellName(5, 26)], ["G23", "A1", "AA5"]);
  assert.equal(linkTo("abc", "600", "G23"), "https://docs.google.com/spreadsheets/d/abc/edit?gid=600#gid=600&range=G23");
  assert.equal(linkTo("abc", "600"), "https://docs.google.com/spreadsheets/d/abc/edit?gid=600#gid=600");
});

test("the tables of a month are found in SUMMARY by their titles, typos included", () => {
  const rows = [
    ["", "PENGELUARAN NISKALA COFFEE SEPTEMBER", "", "PENDAPATAN NISKALA COFFEE SEPTEMBER", "", "PENGELUARAN REK TUNA SEPTEMBER", ""],
    ["", "Keterangan", "Jumlah", "Keterangan", "Jumlah", "Keterangan", "Jumlah"],
    ["", "Bahan", "Rp 9,000", "QR", "Rp 5,000", "Bahan", "Rp 1,000"],
    ["", "Alat", "Rp -", "Shopeefood", "Rp 700", "Lain-lain", "Rp 72,000"],
    ["", "Total", "Rp 9,000", "Total", "Rp 5,700", "Total", "Rp 73,000"],
    ["", "PENGELUARAN REK NISKALA OKTOBER", "", "", "", "", ""],
    ["", "Bahan", "Rp 1", "", "", "", ""],
  ];
  const { income, spending } = readSummaryTables(rows, "2026-09", SOURCES);
  assert.equal(income.range, "D1:E5");
  assert.deepEqual([...income.lines], [
    ["qris", { label: "QR", amount: 5000, cell: "E3" }],
    ["shopeefood", { label: "Shopeefood", amount: 700, cell: "E4" }],
  ]);
  assert.deepEqual([...spending.keys()], [null, 1]);
  assert.deepEqual(spending.get(1).lines.get("Operasional"), { label: "Lain-lain", amount: 72000, cell: "G4" });
  assert.deepEqual([...readSummaryTables(rows, "2026-10", SOURCES).spending.keys()], [3]);
});

test("the rows of a month's tab belong to the date above them; another layout is not guessed at", () => {
  const rows = [
    ["", "NO", "TANGGAL", "DESKRIPSI", "REKENING", "", "QTY", "HARGA"],
    ["", "", "2/11/2026", "Shopee", "", "", "", ""],
    ["", "", "", "Sirup", "Penjualan", "Bahan", "1", "Rp 110,000"],
    ["", "", "", "Diskon", "Penjualan", "Bahan", "1", "-Rp 10,000"],
    ["", "", "", "Subtotal", "", "", "", "Rp 100,000"],
    ["", "", "3/11/2026", "Tim", "", "", "", ""],
    ["", "", "", "Gaji Budi", "Cash", "Operasional", "1", "Rp 50,000"],
  ];
  assert.deepEqual(
    readMonthRows(rows, SOURCES).map((found) => [found.line, found.group, found.date, found.name, found.sourceId, found.category, found.amount]),
    [
      [3, 2, "2026-11-02", "Sirup", 2, "Bahan Baku", 110000],
      [4, 2, "2026-11-02", "Diskon", 2, "Bahan Baku", -10000],
      [7, 6, "2026-11-03", "Gaji", 1, "Operasional", 50000],
    ]
  );
  assert.equal(readMonthRows([["TANGGAL", "TOKO"], ["2/11/2026", "Shopee"]], SOURCES), null);
});

test("a nota on another rekening is one difference; what is the same is not listed", () => {
  const sheet = [row(1, "Saus Tomat Pouch 1 kg", 19000), row(1, "Cuka Botol", 6300), row(9, "Beras", 50000)];
  const pos = [item(7, "Saus Tomat", 19000, { sourceId: 1 }), item(7, "Cuka", 6300, { sourceId: 1 }), item(8, "Beras", 50000)];
  assert.deepEqual(brief(findDifferences(sheet, pos)), [
    ["source", [[2, -25300], [1, 25300]], ["Saus Tomat Pouch 1 kg", "Cuka Botol"], ["Saus Tomat", "Cuka"]],
  ]);
});

test("a discount of its own in the sheet and off the prices in the POS is no difference", () => {
  // Three notas of the POS are one of the sheet; one was paid from Tunai.
  const sheet = [row(1, "Banana Nugget", 110000), row(1, "House Blend", 370000), row(1, "Sirup Caramel", 110000), row(1, "Diskon", -40000)];
  const pos = [item(1, "Banana Nugget", 90000), item(2, "Espresso", 360010, { sourceId: 1 }), item(3, "Sirup Salted Caramel", 99990)];
  const [difference, ...rest] = findDifferences(sheet, pos);
  assert.equal(rest.length, 0);
  assert.deepEqual(brief([difference])[0].slice(0, 2), ["source", [[2, -360010], [1, 360010]]]);
  assert.deepEqual(difference.pos.map(({ nota }) => nota), [2]);

  assert.deepEqual(findDifferences(sheet, [item(1, "Semua", 550000)]), []);
});

test("rows of one side, another kategori and another amount are told apart", () => {
  const sheet = [row(1, "Token", 20000, { sourceId: 1, category: "Operasional" }), row(2, "Detergen", 10000), row(3, "Kopi Susu", 30000)];
  const pos = [item(1, "Detergen", 10000, { category: "Perlengkapan" }), item(2, "Kopi", 25000), item(3, "Kertas", 7000, { date: "2026-11-20", category: "Promosi" })];
  assert.deepEqual(brief(findDifferences(sheet, pos)).sort(), [
    ["amount", [[2, -5000]], ["Kopi Susu"], ["Kopi"]],
    ["category", [[2, -10000], [2, 10000]], ["Detergen"], ["Detergen"]],
    ["pos", [[2, 7000]], [], ["Kertas"]],
    ["sheet", [[1, -20000]], ["Token"], []],
  ]);
});

test("the day a sheet is filled in to is where the orders add up to its figure", () => {
  const orders = [["2026-12-01", 50000], ["2026-12-19", 30000], ["2026-12-20", 20000]].map(([date, amount]) => ({ date, amount }));
  assert.equal(filledUntil(orders, 80000), "2026-12-19");
  // The whole month, or no day at all: nothing to say.
  assert.equal(filledUntil(orders, 100000), null);
  assert.equal(filledUntil(orders, 60000), null);
  assert.equal(filledUntil(orders, 0), null);
});

test("orders typed twice are the same customer and amount within minutes", () => {
  const order = (code, customer, amount, minute) => ({ code, customer, amount, minute });
  const orders = [order("A", "soni", 48000, 0), order("B", "soni", 48000, 4), order("C", "soni", 48000, 300), order("D", "", 5000, 0), order("E", "", 5000, 1)];
  assert.deepEqual(doubles(orders).map(({ code }) => code), ["A", "B"]);
});

test("an order typed again another day carries the very same second", () => {
  const order = (code, customer, clock, minute) => ({ code, customer, clock, minute, amount: 48000 });
  const orders = [order("A", "soni", "14:52:22", 0), order("B", "soni", "14:52:22", 2880), order("C", "soni", "14:52:23", 9000), order("D", "budi", "14:52:22", 5760)];
  assert.deepEqual(doubles(orders).map(({ code }) => code), ["A", "B"]);
});

test("orders that add up to an amount: none, one set, or more", () => {
  const orders = (...amounts) => amounts.map((amount) => ({ amount }));
  assert.deepEqual(combinationOf(orders(20000, 30000), 40000), { ways: "none" });
  const some = orders(20000, 30000, 7000);
  assert.deepEqual(combinationOf(some, 27000), { ways: "one", orders: [some[0], some[2]] });
  assert.deepEqual(combinationOf(orders(20000, 30000, 50000), 50000), { ways: "many" });
  assert.deepEqual(combinationOf(orders(5000, 5000), 5000), { ways: "many" });
  // Too many different totals to try.
  assert.equal(combinationOf(Array.from({ length: 40 }, (_, index) => ({ amount: 2 ** (index % 20) + index })), 10 ** 6), null);
});

test("tunai and QRIS the wrong way round: the orders that can be it, those with a sign first", () => {
  const order = (code, date, amount, clock = "10:00:00", minute = 0) => ({ code, date, amount, clock, minute, name: code, customer: code });
  const channels = new Map([
    ["tunai", [order("A", "2026-07-24", 30000), order("B", "2026-07-27", 90000), order("C", "2026-07-28", 20000), order("D", "2026-07-29", 40000)]],
    ["qris", [order("E", "2026-07-25", 100000)]],
  ]);
  const swap = findSwap(channels, { tunai: 140000, qris: 150000 }, { tunai: "2026-07-22", qris: "2026-07-25" });
  assert.deepEqual([swap.high, swap.low, swap.amount, swap.over, swap.short, swap.ways], ["tunai", "qris", 40000, 40000, 50000, "one"]);
  // B is more than what is off, so it is none of them.
  assert.deepEqual(swap.leads.map(({ code, time, why }) => [code, time, why]), [
    ["A", "10:00", { isEarly: true, isExact: false, isOnly: false, twin: null }],
    ["D", "10:00", { isEarly: false, isExact: true, isOnly: true, twin: null }],
  ]);
  assert.deepEqual(swap.others.map(({ code }) => code), ["C"]);

  // QRIS comes in less its fee: what is short of it need not add up.
  assert.equal(findSwap(channels, { tunai: 100000, qris: 120000 }, {}).ways, null);
  // Both too high, the same, or one that is not in the sheet: no swap.
  for (const figures of [{ tunai: 100000, qris: 50000 }, { tunai: 180000, qris: 150000 }, { tunai: 140000 }]) {
    assert.equal(findSwap(channels, figures, {}), null);
  }
});
