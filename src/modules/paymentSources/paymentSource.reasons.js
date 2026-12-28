// Dashboard → Gap Rekening → Kenapa? (admins): why the figures of a month are
// not the Google Sheet's, and why its gap is a minus. It lays the orders of each
// channel and the barang of the notas next to the sheet, and points at the cell
// or row to look at. It only reads: the POS, the notas and the sheet stay as
// they are, and Claude is not asked.
const createError = require("http-errors");
const { pool } = require("../../infrastructure/database/pool");
const googleSheet = require("../../infrastructure/googleSheets/googleSheet");
const { claudeConnection } = require("../integrations/integration.service");
const { MONTH, RAW_CATEGORY, channelOf, keyOf, nextMonth } = require("./paymentSource.gap");
const { loadItems } = require("./paymentSource.items");
const { report } = require("./paymentSource.match");
const { moneyOf } = require("./paymentSource.orderIncome");
const { rangeOf, readMonthRows, readSummaryTables } = require("./paymentSource.sheetTables");

// The sheet shows whole rupiah, so figures may be a little off.
const TOLERANCE = 2;
// The prices of a nota are rounded once its discount is off them.
const NOTA_TOLERANCE = 100;
const MAX_ORDERS = 3;
const MAX_BIGGEST = 5;
const MAX_SPLIT = 12;
const CLOSE_DAYS = 3;
// The same customer, menu total and channel this close together: typed twice?
const DOUBLE_MINUTES = 10;
// More different totals than this and the combinations of orders are not counted.
const MAX_TOTALS = 5000;

const sum = (rows) => rows.reduce((total, row) => total + row.amount, 0);
const isNear = (a, b, tolerance = TOLERANCE) => Math.abs(a - b) < tolerance;
const groupBy = (rows, keyOfRow) => {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOfRow(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
};
const bucketOf = (row) => `${row.sourceId}|${row.category}`;
const sameValues = (a, b, valueOf) => {
  const [one, other] = [new Set(a.map(valueOf)), new Set(b.map(valueOf))];
  return one.size === other.size && [...one].every((value) => other.has(value));
};


// How a row of the sheet can be like a barang of a nota.
const DAY_MS = 24 * 60 * 60 * 1000;
const wordsOf = (name) => String(name).toLowerCase().split(/[^a-z]+/).filter((word) => word.length > 3);
const isSameAmount = (row, item) => isNear(row.amount, item.amount);
const isSameLine = (row, item) => bucketOf(row) === bucketOf(item);
const isSameDay = (row, item) => row.date === item.date;
const isCloseBy = (row, item) => Math.abs(new Date(row.date) - new Date(item.date)) <= CLOSE_DAYS * DAY_MS;
const isSameName = (row, item) => keyOf(row.name) === keyOf(item.name);
// The brand is often on one side only: a word in common will do.
const isAlike = (row, item) =>
  isSameName(row, item) || wordsOf(row.name).some((word) => wordsOf(item.name).includes(word));
// Bahan baku and the other barang are numbered apart.
const notaOf = (item) => `${item.category === RAW_CATEGORY}|${item.nota}`;

const kindOf = (sheet, pos) => {
  if (!pos.length) return "sheet";
  if (!sheet.length) return "pos";
  if (!isNear(sum(sheet), sum(pos), NOTA_TOLERANCE)) return "amount";
  if (!sameValues(sheet, pos, (row) => row.sourceId)) return "source";
  return sameValues(sheet, pos, (row) => row.category) ? null : "category";
};

// Some of the groups that add up to an amount, or null. Few groups are left by
// the time this is asked; more than MAX_SPLIT are not tried.
const splitOf = (groups, amount) => {
  if (groups.length > MAX_SPLIT) return null;
  for (let picked = 1; picked < 2 ** groups.length; picked += 1) {
    const some = groups.filter((_, index) => picked & (1 << index)).flat();
    if (isNear(sum(some), amount, NOTA_TOLERANCE)) return some;
  }
  return null;
};

// What a pair moves per rekening and kategori: POS minus sheet.
const effectOf = ({ sheet, pos }) =>
  [...groupBy([...sheet, ...pos], bucketOf).values()]
    .map((rows) => ({
      sourceId: rows[0].sourceId,
      category: rows[0].category,
      amount: Math.round(sum(rows.filter((row) => pos.includes(row))) - sum(rows.filter((row) => sheet.includes(row)))),
    }))
    .filter(({ amount }) => Math.abs(amount) >= NOTA_TOLERANCE);

// Of a whole nota that is partly elsewhere, only that part and its rows.
const movedPart = ({ sheet, pos }) => {
  const buckets = new Set(sheet.map(bucketOf));
  const moved = pos.filter((item) => !buckets.has(bucketOf(item)));
  if (!moved.length || moved.length === pos.length) return { sheet, pos };
  const rows = sheet.filter((row) => moved.some((item) => isAlike(row, item)));
  return { sheet: rows.length < moved.length ? sheet : rows, pos: moved };
};

// Barang of one nota that differ in the same way are one difference.
const joinPairs = (pairs) => {
  const buckets = (rows) => [...new Set(rows.map(bucketOf))].sort().join();
  const same = ({ kind, sheet, pos }) =>
    [kind, buckets(sheet), buckets(pos), sheet[0]?.group, pos[0] && notaOf(pos[0])].join("#");
  return [...groupBy(pairs, same).values()].map((group) => {
    const [sheet, pos] = [group.flatMap((pair) => pair.sheet), group.flatMap((pair) => pair.pos)];
    return { sheet, pos };
  });
};

// Pairs the rows of the sheet with the barang of the notas, the surest first:
// [{ sheet, pos }], one of them empty for what the other side does not have.
// The POS has the discount of a nota in its prices, the sheet as a row of its
// own, so what is left goes by whole nota before a looser look at single rows.
const pairRows = (sheetRows, posItems) => {
  const pairs = [];
  let rows = sheetRows.filter((row) => row.amount);
  let items = posItems.filter((item) => item.amount);
  const take = (sheet, pos) => {
    pairs.push({ sheet, pos });
    rows = rows.filter((row) => !sheet.includes(row));
    items = items.filter((item) => !pos.includes(item));
  };
  const single = (...fits) => {
    for (const row of rows) {
      const item = items.find((candidate) => fits.every((fit) => fit(row, candidate)));
      if (item) take([row], [item]);
    }
  };
  // A nota of the sheet against one or more of the POS on the same day.
  const whole = (sheetKey, fits = () => true) => {
    for (const sheet of groupBy(rows, sheetKey).values()) {
      const notas = groupBy(items.filter((item) => isSameDay(sheet[0], item) && fits(sheet, item)), notaOf);
      const pos = splitOf([...notas.values()], sum(sheet));
      if (pos) take(sheet, pos);
    }
  };
  const inBuckets = (sheet, item) => sheet.some((row) => isSameLine(row, item));
  const groupOf = (row) => row.group;

  single(isSameAmount, isSameLine, isSameDay, isSameName);
  single(isSameAmount, isSameLine, isSameDay, isAlike);
  single(isSameAmount, isSameDay, isAlike);
  single(isSameAmount, isSameLine, isAlike);
  single(isSameAmount, isAlike);
  single(isSameAmount, isSameLine, isSameDay);
  whole(groupOf, inBuckets);
  whole(groupOf);
  whole((row) => row.date);
  single(isSameAmount, isSameDay);
  single(isSameAmount, isSameLine, isCloseBy);
  single(isSameDay, isSameLine, isAlike);
  for (const sheet of [...groupBy(rows, (row) => `${row.group}|${bucketOf(row)}`).values()]) take(sheet, []);
  for (const pos of [...groupBy(items, (item) => `${notaOf(item)}|${bucketOf(item)}`).values()]) take([], pos);
  return pairs;
};

// The pairs that say something else: [{ kind, effect, sheet, pos }].
const findDifferences = (sheetRows, posItems) => {
  const pairs = pairRows(sheetRows, posItems);
  // Only what moves a total that is off: rows that merely stand elsewhere (one
  // total of the POS for many rows of the sheet) are no reason.
  const totals = new Map();
  const add = (row, sign) => totals.set(bucketOf(row), (totals.get(bucketOf(row)) || 0) + sign * row.amount);
  sheetRows.forEach((row) => add(row, -1));
  posItems.forEach((item) => add(item, 1));
  const isOff = (row) => Math.abs(totals.get(bucketOf(row))) >= TOLERANCE;
  const differing = pairs
    .map((pair) => ({ kind: kindOf(pair.sheet, pair.pos), ...pair }))
    .filter((pair) => pair.kind && effectOf(pair).some(isOff));
  return joinPairs(differing)
    .map((pair) => ({ kind: kindOf(pair.sheet, pair.pos), effect: effectOf(pair), ...movedPart(pair) }))
    .filter(({ kind }) => kind);
};

// The orders of a month by channel, in rupiah: what the POS counts as uang
// masuk, and the fee it took off.
const ordersByChannel = (orders) => {
  const channels = new Map();
  for (const order of orders) {
    const money = moneyOf(order);
    if (!money?.cents) continue;
    const key = keyOf(channelOf(order, money.role)) || "lainnya";
    if (!channels.has(key)) channels.set(key, []);
    channels.get(key).push({
      code: order.order_code,
      date: order.date,
      minute: Number(order.minute),
      clock: order.clock,
      name: order.customer_name,
      customer: keyOf(order.customer_name),
      amount: money.cents / 100,
      fee: Number(order.order_type === "Online" ? order.platform_fee : order.qris_fee) || 0,
    });
  }
  return channels;
};

const uangMasukUntil = (orders, date) => sum(orders.filter((order) => order.date <= date));

// The last day up to which a channel is exactly what the sheet says while more
// orders came after it: the sheet has not been filled in further. null when
// there is no such day.
const filledUntil = (orders, figure) => {
  if (!figure) return null;
  const days = [...new Set(orders.map((order) => order.date))].sort();
  return days.slice(0, -1).findLast((date) => isNear(uangMasukUntil(orders, date), figure)) || null;
};

// The order that is the same once more: minutes apart, or on another day at the
// very same second.
const twinOf = (order, orders) =>
  orders.find(
    (other) =>
      other !== order &&
      order.customer &&
      other.customer === order.customer &&
      isNear(other.amount, order.amount) &&
      (Math.abs(other.minute - order.minute) <= DOUBLE_MINUTES || (order.clock && other.clock === order.clock))
  );
const doubles = (orders) => orders.filter((order) => twinOf(order, orders));

// Which orders add up to an amount: { ways: "none" }, { ways: "one", orders }
// or { ways: "many" }. null when there is too much to try.
const combinationOf = (orders, amount) => {
  // Every total that can be made, with its orders; null when made in more ways.
  let totals = new Map([[0, []]]);
  for (const order of orders) {
    const next = new Map(totals);
    for (const [total, picked] of totals) {
      const reached = total + Math.round(order.amount);
      if (reached <= amount) next.set(reached, picked && !next.has(reached) ? [...picked, order] : null);
    }
    if (next.size > MAX_TOTALS) return null;
    totals = next;
  }
  if (!totals.has(amount)) return { ways: "none" };
  const only = totals.get(amount);
  return only ? { ways: "one", orders: only } : { ways: "many" };
};

// Tunai and QRIS the wrong way round: an order in the wrong channel leaves one
// too high and the other as much too low. null when they are not. The orders of
// the one too high that can be it, those with something to say for it (why)
// first. firstDays: per channel the day of its first order ever.
const findSwap = (channels, figures, firstDays) => {
  if (!("tunai" in figures && "qris" in figures)) return null;
  const offOf = (key) => sum(channels.get(key) || []) - figures[key];
  const [high, low] = offOf("tunai") > 0 ? ["tunai", "qris"] : ["qris", "tunai"];
  const [over, short] = [offOf(high), -offOf(low)];
  const amount = Math.round(Math.min(over, short));
  if (amount < TOLERANCE) return null;

  const all = channels.get(high);
  const can = all.filter((order) => order.amount < amount + TOLERANCE || (order.amount < over + TOLERANCE && twinOf(order, all)));
  // QRIS comes in less its fee, so only what is too high has to add up exactly.
  const combination = over <= short + TOLERANCE ? combinationOf(can, amount) : null;
  const firstDay = firstDays[low] || null;
  const orders = can.map((order) => ({
    code: order.code,
    date: order.date,
    time: order.clock.slice(0, 5),
    customer: order.name,
    amount: order.amount,
    why: {
      isEarly: Boolean(firstDay) && order.date < firstDay,
      isExact: isNear(order.amount, amount),
      isOnly: Boolean(combination?.orders?.includes(order)),
      twin: twinOf(order, all)?.code || null,
    },
  }));
  const isLead = ({ why }) => Object.values(why).some(Boolean);
  return {
    high,
    low,
    amount,
    over,
    short,
    firstDay,
    ways: combination?.ways || null,
    leads: orders.filter(isLead),
    others: orders.filter((order) => !isLead(order)),
  };
};

const createGapReasonsService = ({
  db,
  loadReport = report,
  connection = claudeConnection,
  sheet = googleSheet,
}) => {
  const loadOrders = async (month) => {
    const [rows] = await db.query(
      `SELECT o.order_code, o.customer_name, DATE_FORMAT(o.order_date, '%Y-%m-%d') AS date,
              TIMESTAMPDIFF(MINUTE, '2020-01-01', o.order_date) AS minute,
              DATE_FORMAT(o.order_date, '%H:%i:%s') AS clock, o.order_type, o.payment_method, o.net_total,
              o.qris_fee, op.platform_name, op.platform_fee, cod.order_id AS catering_order_id,
              cod.payment_plan AS catering_payment_plan, cod.dp_received AS catering_dp_received,
              cod.is_paid AS catering_is_paid
       FROM orders o
       LEFT JOIN order_platforms op ON op.order_id = o.id
       LEFT JOIN order_catering_details cod ON cod.order_id = o.id
       WHERE o.order_date >= ? AND o.order_date < ?
       ORDER BY o.order_date, o.id`,
      [`${month}-01`, `${nextMonth(month)}-01`]
    );
    return rows;
  };

  // The day of the first order ever paid with tunai and with QRIS.
  const loadFirstDays = async () => {
    const [[days]] = await db.query(
      `SELECT DATE_FORMAT(MIN(CASE WHEN LOWER(payment_method) IN ('tunai', 'cash') THEN order_date END), '%Y-%m-%d') AS tunai,
              DATE_FORMAT(MIN(CASE WHEN LOWER(payment_method) LIKE '%qr%' THEN order_date END), '%Y-%m-%d') AS qris
       FROM orders
       WHERE order_type NOT IN ('Online', 'Crew')`
    );
    return days;
  };

  // One channel: what the POS and the sheet say, and what may explain it.
  const incomeOf = (line, figures, channels, until, swap, link) => {
    const orders = channels.get(line.key) || [];
    const pos = line.actual ?? line.counted;
    const inSheet = figures[line.key] || 0;
    const mine = line.counted - inSheet;
    const brief = (rows) => ({
      count: rows.length,
      first: rows.slice(0, MAX_ORDERS).map(({ code, date, amount }) => ({ code, date, amount })),
    });
    return {
      key: line.key,
      label: line.label,
      pos,
      sheet: inSheet,
      isInSheet: line.key in figures,
      isTyped: line.actual !== null,
      counted: line.counted,
      orders: orders.length,
      fee: orders.reduce((total, order) => total + order.fee, 0),
      until: until && { date: until, pos: uangMasukUntil(orders, until) },
      swapped: swap && [swap.high, swap.low].includes(line.key) ? swap : null,
      doubles: brief(until ? [] : doubles(orders).filter((order) => order.amount < mine + TOLERANCE)),
      url: link,
    };
  };

  // { month, links, isChanged, income: [...], spending: { differences, uncounted }, biggest }
  const forMonth = async (month) => {
    if (!MONTH.test(month)) throw createError(400, "Bulan tidak valid.");
    const connected = await connection();
    if (!connected) throw createError(400, "Isi API key Claude dan link Google Sheet dulu di Pengaturan → API.");
    const { sources: all } = await loadReport();
    const sources = all.filter((source) => source.id !== null);
    const rowOf = (source) => source.months.find((row) => row.month === month);
    if (!sources.some((source) => rowOf(source)?.sheet)) {
      throw createError(400, "Bulan ini belum ada angka sheet-nya. Klik Cocokkan dengan AI dulu.");
    }

    const { id, gid } = sheet.parseLink(connected.sheetLink);
    const [summary, tab, items, orders, firstDays] = await Promise.all([
      sheet.readTab(id, gid),
      sheet.readMonthTab(id, month),
      loadItems(db, month, sources),
      loadOrders(month),
      loadFirstDays(),
    ]);
    const tables = readSummaryTables(summary, month, sources);
    const rows = readMonthRows(tab.rows, sources);
    const summaryLink = (range) => sheet.linkTo(id, gid, range);
    const tabLink = (range) => sheet.linkTo(id, tab.gid, range);
    const rowsLink = (list) => tabLink(rangeOf(list));

    const channels = ordersByChannel(orders);
    const figures = Object.assign({}, ...sources.map((source) => rowOf(source)?.sheet?.income || {}));
    // The day the sheet is filled in to, as most channels say it.
    const days = [...channels]
      .map(([key, list]) => filledUntil(list, figures[key]))
      .filter(Boolean)
      .sort();
    const until = days.at(-1) || null;
    // A sheet that is not filled in yet is short by itself.
    const swap = until ? null : findSwap(channels, figures, firstDays);
    const income = sources
      .flatMap((source) => rowOf(source)?.sheet ? rowOf(source).income : [])
      .filter((line) => line.key in figures || line.counted)
      .map((line) => {
        // Without a row of its own the whole table is what there is to look at.
        const place = tables.income?.lines.get(line.key)?.cell || tables.income?.range;
        return incomeOf(line, figures, channels, until, swap, summaryLink(place));
      });

    // Rows of the month's tab that SUMMARY does not count: its label is not theirs.
    const uncounted = [];
    for (const [sourceId, { lines }] of rows ? tables.spending : []) {
      for (const [category, { label, amount, cell }] of lines) {
        const own = rows.filter((row) => (sourceId === null || row.sourceId === sourceId) && row.category === category);
        if (isNear(sum(own), amount)) continue;
        uncounted.push({
          sourceId,
          category,
          // The kategori as SUMMARY and as the tab have it: often the reason.
          labels: { summary: label, tab: own[0]?.label ?? null },
          tab: sum(own),
          summary: amount,
          cell,
          url: summaryLink(cell),
          rows: own.map((row) => ({ line: row.line, name: row.name, date: row.date, amount: row.amount, url: rowsLink([row]) })),
        });
      }
    }

    const differences = findDifferences(rows || [], rows ? items : []).map(({ kind, effect, sheet: sheetRows, pos }) => ({
      kind,
      effect,
      url: sheetRows.length ? rowsLink(sheetRows) : null,
      sheet: sheetRows.map(({ group: _group, label: _label, ...row }) => row),
      pos: pos.map(({ ref: _ref, ...item }) => item),
    }));

    // The figures were read a while ago: has SUMMARY moved on since?
    const isMoved = (lines, known) =>
      [...(lines || [])].some(([key, { amount }]) => key in (known || {}) && !isNear(amount, known[key]));
    const isChanged =
      isMoved(tables.income?.lines, figures) ||
      sources.some((source) => isMoved(tables.spending.get(source.id)?.lines, rowOf(source)?.sheet?.spending));

    // The biggest belanja of each rekening, for whichever gap is a minus.
    const biggestOf = (list) =>
      sources.flatMap((source) =>
        list
          .filter((row) => row.sourceId === source.id)
          .sort((a, b) => b.amount - a.amount)
          .slice(0, MAX_BIGGEST)
      );

    return {
      month,
      isChanged,
      isReadable: Boolean(rows),
      links: { summary: summaryLink(), month: tabLink() },
      income,
      spending: {
        differences,
        uncounted,
        links: [...tables.spending].map(([sourceId, { range }]) => ({ sourceId, url: summaryLink(range) })),
      },
      biggest: {
        sheet: biggestOf(rows || []).map(({ group: _group, label: _label, ...row }) => ({ ...row, url: rowsLink([row]) })),
        pos: biggestOf(items).map(({ ref: _ref, ...item }) => item),
      },
    };
  };

  return { forMonth };
};

module.exports = {
  ...createGapReasonsService({ db: pool }),
  combinationOf,
  createGapReasonsService,
  doubles,
  filledUntil,
  findDifferences,
  findSwap,
  pairRows,
};
