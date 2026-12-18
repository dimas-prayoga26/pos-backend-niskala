// The Semua history of the Belanja page: posted nota of both kinds, one struk
// per belanja. A belanja holding bahan baku and barang Lainnya is saved as two
// nota sharing belanja_key (see notaSchema); here they are one struk again,
// bahan baku first. Every other nota is a struk on its own.
const { number } = require("../../shared/utils/validate");
const { dateRange } = require("./shopping.nota");

const STRUK_PAGE_SIZE = 10;
const KIND_ORDER = ["raw", "supply"];

// The belanja a nota (alias p) belongs to.
const belanjaOf = (kind) => `COALESCE(p.belanja_key, CONCAT('${kind}-', p.id))`;

const createBelanjaHistory = (engines) => {
  const ordered = KIND_ORDER.map((kind) => engines.find((engine) => engine.kind === kind));

  // ?page=&search=&from=&to=&pageSize=: struk whose toko, barang or merk match
  // the search (a belanja matches when any of its nota does, and then shows
  // whole), newest first; total and totalSpending count every matching struk.
  const listPosted = async ({ page = 1, search = "", from, to, pageSize } = {}) => {
    page = Math.max(1, Math.floor(Number(page) || 1));
    const size = pageSize == null || pageSize === "" ? STRUK_PAGE_SIZE : number(pageSize, 1, 1000, 0, "Jumlah per halaman");
    const period = dateRange({ from, to });
    const parts = ordered.map((engine) => {
      const hit = engine.searchCondition(search);
      return {
        sql: `SELECT ${belanjaOf(engine.kind)} AS belanja, p.purchase_date, p.created_at, p.total, ${hit.sql} AS hit
              FROM ${engine.purchasesTable} p WHERE p.status = 'posted'${period.sql}`,
        params: [...hit.params, ...period.params],
      };
    });
    const grouped = `SELECT belanja, MAX(purchase_date) AS day, MAX(created_at) AS made, SUM(total) AS total
      FROM (${parts.map((part) => part.sql).join(" UNION ALL ")}) u
      GROUP BY belanja HAVING MAX(hit) = 1`;
    const params = parts.flatMap((part) => part.params);
    const db = ordered[0].db;
    const [[count]] = await db.query(
      `SELECT COUNT(*) AS total, COALESCE(SUM(total), 0) AS spending FROM (${grouped}) g`,
      params
    );
    const [rows] = await db.query(
      `SELECT belanja FROM (${grouped}) g ORDER BY day DESC, made DESC, belanja DESC LIMIT ? OFFSET ?`,
      [...params, size, (page - 1) * size]
    );
    const keys = rows.map((row) => row.belanja);
    const notas = keys.length
      ? (
          await Promise.all(
            ordered.map((engine) =>
              engine.findPosted(`${belanjaOf(engine.kind)} IN (?)${period.sql}`, [keys, ...period.params])
            )
          )
        ).flat()
      : [];

    return {
      struks: keys.map((key) => toStruk(key, notas.filter((nota) => (nota.belanjaKey || `${nota.kind}-${nota.id}`) === key))),
      total: Number(count.total),
      totalSpending: Number(count.spending),
      page,
    };
  };

  return { listPosted };
};

// One struk: the toko, tanggal and sumber of its first nota, its nota (parts)
// bahan baku first, and their grand totals added up.
const toStruk = (key, parts) => {
  const [first] = parts;
  return {
    key,
    date: first?.date,
    supplierName: first?.supplierName || "",
    paymentMethod: first?.paymentMethod || "",
    total: Math.round(parts.reduce((sum, part) => sum + part.total, 0) * 100) / 100,
    parts,
  };
};

module.exports = { createBelanjaHistory };
