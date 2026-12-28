// Reads the bookkeeping Google Sheet by its layout, without Claude: the tables
// of the SUMMARY tab and the rows of a month's tab, each with the cell it
// stands in, so Gap Rekening can point at it. What it does not recognise is
// left out; the figures themselves stay the ones Claude read.
const { cellName, monthName, parseAmount } = require("../../infrastructure/googleSheets/googleSheet");
const { CATEGORIES, findNotaSource, keyOf } = require("./paymentSource.gap");
const { hideNames } = require("./paymentSource.items");

const CATEGORY_NAMES = {
  bahan: "Bahan Baku",
  alat: "Peralatan",
  lainlain: "Operasional",
  ...Object.fromEntries(CATEGORIES.map((category) => [keyOf(category), category])),
};
const CHANNEL_NAMES = { qr: "qris", cash: "tunai" };
const TOTAL = "total";

const categoryOf = (cell) => CATEGORY_NAMES[keyOf(cell)] || null;
const channelOf = (cell) => CHANNEL_NAMES[keyOf(cell)] || keyOf(cell);

// Which rekening a table is about, by its title without the month: "Rek Cafe"
// is where the sales come in; null for all of them ("Niskala Coffee").
const sourceOfTitle = (title, sources) => {
  if (/\bCOFFEE\b/.test(title)) return null;
  const role = /\b(CAFE|PENJUALAN)\b/.test(title) ? "sales" : /\b(TUNAI?|CASH|KASIR)\b/.test(title) ? "cash" : null;
  if (role) return sources.find((source) => source.role === role);
  const name = title.replace(/\b(PENGELUARAN|REK|REKENING)\b/g, "");
  return keyOf(name) ? sources.find((source) => keyOf(source.name).includes(keyOf(name))) : undefined;
};

// { income, spending: Map(rekening id, or null for all -> table) } of one month;
// a table: { range, lines: Map(channel or kategori -> { label, amount, cell }) }.
const readSummaryTables = (rows, month, sources) => {
  const tables = { income: null, spending: new Map() };
  const name = monthName(month);
  rows.forEach((row, index) =>
    row.forEach((cell, column) => {
      const title = cell.toUpperCase();
      const isIncome = title.startsWith("PENDAPATAN");
      if (!(isIncome || title.startsWith("PENGELUARAN")) || !title.split(/\s+/).includes(name)) return;
      const source = isIncome ? null : sourceOfTitle(title.replace(name, "").trim(), sources);
      if (source === undefined) return;

      const lines = new Map();
      let line = index + 1;
      for (; rows[line]?.[column]; line += 1) {
        const label = rows[line][column];
        const amount = parseAmount(rows[line][column + 1]);
        const key = isIncome ? channelOf(label) : categoryOf(label);
        if (key && key !== TOTAL && amount !== null) {
          lines.set(key, { label, amount, cell: cellName(line + 1, column + 1) });
        }
        if (keyOf(label) === TOTAL) {
          line += 1;
          break;
        }
      }
      const table = { range: `${cellName(index + 1, column)}:${cellName(line, column + 1)}`, lines };
      if (isIncome) tables.income = table;
      else tables.spending.set(source?.id ?? null, table);
    })
  );
  return tables;
};

// The rows of a month's tab that hold an amount: [{ line, group, date, store,
// name, sourceId, category, label, amount }] (label: the kategori as typed). A row with a date is the heading of the
// rows below it (group: its line). null when the tab has another layout.
const readMonthRows = (rows, sources) => {
  const head = rows.findIndex((row) => ["TANGGAL", "REKENING", "HARGA"].every((title) => row.includes(title)));
  if (head < 0) return null;
  const at = (title) => rows[head].indexOf(title);
  const [day, account, price] = [at("TANGGAL"), at("REKENING"), at("HARGA")];

  const found = [];
  let heading = { line: 0, date: null, store: "" };
  rows.slice(head + 1).forEach((row, index) => {
    const line = head + index + 2;
    const [, date, monthNumber, year] = (row[day] || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/) || [];
    if (date) {
      heading = {
        line,
        date: `${year}-${monthNumber.padStart(2, "0")}-${date.padStart(2, "0")}`,
        store: hideNames(row[day + 1]),
      };
    }
    const category = categoryOf(row[account + 1]);
    const amount = parseAmount(row[price]);
    if (!row[account] || !category || amount === null) return;
    found.push({
      line,
      group: heading.line,
      date: heading.date,
      store: heading.store,
      name: hideNames(row[day + 1]),
      sourceId: findNotaSource(sources, { payment_method: row[account] })?.id ?? null,
      category,
      label: row[account + 1],
      amount,
    });
  });
  return found;
};

// The cells of these rows of a month's tab, from the first to the last.
const rangeOf = (rows) => {
  const lines = rows.map((row) => row.line);
  return `A${Math.min(...lines)}:I${Math.max(...lines)}`;
};

module.exports = { rangeOf, readMonthRows, readSummaryTables };
