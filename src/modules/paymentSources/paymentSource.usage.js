// Dashboard → Gap Rekening → Sisa Uang → Rincian (admins): what the uang keluar
// of Uang Tunai and Rek. Penjualan went to in a year, barang by barang, as the
// Google Sheet and as the POS have it, each with its row in the sheet. It only
// reads, and Claude is not asked. Without the sheet there is still the POS.
const createError = require("http-errors");
const { pool } = require("../../infrastructure/database/pool");
const googleSheet = require("../../infrastructure/googleSheets/googleSheet");
const { claudeConnection } = require("../integrations/integration.service");
const { hideNames, loadItems } = require("./paymentSource.items");
const { REFERENCE_TYPES } = require("./paymentSource.ledger");
const { report } = require("./paymentSource.match");
const { pairRows } = require("./paymentSource.reasons");
const { rangeOf, readMonthRows } = require("./paymentSource.sheetTables");

const YEAR = /^\d{4}$/;
// As the gap report calls saldo keluar recorded by hand.
const MANUAL_CATEGORY = "Saldo Keluar";

const createGapUsageService = ({
  db,
  loadReport = report,
  connection = claudeConnection,
  sheet = googleSheet,
}) => {
  const loadManual = async (year) => {
    const [rows] = await db.query(
      `SELECT payment_source_id, DATE_FORMAT(mutation_date, '%Y-%m-%d') AS date, note, amount_out
       FROM history_payment_source_mutations
       WHERE reference_type = ? AND amount_out > 0 AND mutation_date >= ? AND mutation_date < ?
       ORDER BY mutation_date, id`,
      [REFERENCE_TYPES.manual, `${year}-01-01`, `${Number(year) + 1}-01-01`]
    );
    return rows.map((row) => ({
      nota: null,
      date: row.date,
      store: "",
      name: hideNames(row.note) || MANUAL_CATEGORY,
      sourceId: row.payment_source_id,
      category: MANUAL_CATEGORY,
      amount: Number(row.amount_out),
    }));
  };

  // { id, tabs, message }: id null while no sheet is set up; a sheet that can't
  // be read says why, and leaves the POS as it is.
  const readSheet = async (months) => {
    const connected = await connection();
    if (!connected) return { id: null, tabs: [], message: null };
    const { id } = sheet.parseLink(connected.sheetLink);
    try {
      return { id, tabs: await sheet.readMonthTabs(id, months), message: null };
    } catch (error) {
      if (error.status !== 502) throw error;
      return { id, tabs: [], message: error.message };
    }
  };

  // { year, hasSheet, message, months: [{ month, url, isReadable }],
  //   sheet: [{ month, line, date, store, name, sourceId, category, amount, url }],
  //   pos: [{ month, nota, date, store, name, sourceId, category, amount,
  //           sheet: { lines: [first, last], url } or null }] }
  const forYear = async (year) => {
    if (!YEAR.test(year)) throw createError(400, "Tahun tidak valid.");
    const data = await loadReport();
    const sources = data.sources.filter((source) => source.id !== null);
    // Only where sales come in, as the cards; the pairs need all of them.
    const shown = new Set(sources.filter((source) => source.role).map((source) => source.id));
    const isShown = (item) => shown.has(item.sourceId) && item.amount;
    const months = data.months.filter((month) => month.startsWith(`${year}-`));

    const [{ id, tabs, message }, manual, ...itemsByMonth] = await Promise.all([
      readSheet(months),
      loadManual(year),
      ...months.map((month) => loadItems(db, month, sources)),
    ]);

    const result = { year, hasSheet: Boolean(id), message, months: [], sheet: [], pos: [] };
    months.forEach((month, index) => {
      const tab = tabs[index];
      const rows = tab ? readMonthRows(tab.rows, sources) : null;
      const items = itemsByMonth[index];
      const linkTo = (list) => sheet.linkTo(id, tab.gid, rangeOf(list));
      const rowsOf = new Map(
        rows ? pairRows(rows, items).flatMap((pair) => pair.pos.map((item) => [item.ref, pair.sheet])) : []
      );
      // A barang of a nota with the rows of the sheet it is written in.
      const withRows = ({ ref, ...item }) => {
        const own = rowsOf.get(ref) || [];
        const lines = own.map((row) => row.line);
        return {
          month,
          ...item,
          sheet: own.length ? { lines: [Math.min(...lines), Math.max(...lines)], url: linkTo(own) } : null,
        };
      };

      result.months.push({ month, url: tab ? sheet.linkTo(id, tab.gid) : null, isReadable: Boolean(rows) });
      result.sheet.push(
        ...(rows || []).filter(isShown).map(({ group: _group, label: _label, ...row }) => ({ month, ...row, url: linkTo([row]) }))
      );
      result.pos.push(
        ...[...items, ...manual.filter((item) => item.date.startsWith(month))].filter(isShown).map(withRows)
      );
    });
    return result;
  };

  return { forYear };
};

module.exports = { ...createGapUsageService({ db: pool }), createGapUsageService };
