const { pool } = require("../../infrastructure/database/pool");
const { todayKey } = require("../../shared/utils/validate");
const { qrisFeeOf, roundMoney } = require("./order.fees");

// What the customer paid (or the platform paid out): uang bersih + biaya QRIS.
const paidAmountSql = (alias) => `(${alias}.net_total + ${alias}.qris_fee)`;

const orderPhoneDigits = "REGEXP_REPLACE(customer_phone, '[+().[:space:]-]', '')";
const namedOfflineOrder = `order_type = 'Offline'
  AND TRIM(customer_name) <> ''
  AND LOWER(TRIM(customer_name)) NOT REGEXP '^guest(-[0-9]+)?$'`;

const findCustomerName = async (phone) => {
  const numbers = phone.startsWith("08") ? [phone, "62" + phone.slice(1)] : [phone];
  const [rows] = await pool.query(
    `SELECT TRIM(customer_name) AS name FROM orders
     WHERE ${namedOfflineOrder} AND ${orderPhoneDigits} IN (?)
     ORDER BY id DESC LIMIT 1`,
    [numbers]
  );
  return rows[0]?.name ?? null;
};

const findCustomerSuggestions = async (prefix) => {
  const [rows] = await pool.query(
    `WITH digits AS (
       SELECT id, TRIM(customer_name) AS name, ${orderPhoneDigits} AS number_digits
       FROM orders WHERE ${namedOfflineOrder} AND customer_phone IS NOT NULL
     ), phones AS (
       SELECT id, name, CASE WHEN number_digits LIKE '628%'
         THEN CONCAT('0', SUBSTRING(number_digits, 3)) ELSE number_digits END AS phone
       FROM digits
     ), matches AS (
       SELECT id, name, phone, ROW_NUMBER() OVER (PARTITION BY phone ORDER BY id DESC) AS position_for_phone
       FROM phones WHERE phone LIKE CONCAT(?, '%') AND phone REGEXP '^[0-9]{10,15}$'
     )
     SELECT name, phone FROM matches WHERE position_for_phone = 1
     ORDER BY (phone = ?) DESC, id DESC LIMIT 5`,
    [prefix, prefix]
  );
  return rows;
};

// Catering paid amount: Full plans count as fully paid, DP plans use dp_received.
const mapOrder = (row, items = []) => {
  if (!row) return null;

  const qrisFee = Number(row.qris_fee || 0);
  const netTotal = Number(row.net_total || 0);
  // bills.totalWithTax keeps its name for the struk and catering: what was
  // paid, before the QRIS fee (net_total + qris_fee).
  const totalWithTax = roundMoney(netTotal + qrisFee);
  const cateringPaymentPlan = row.catering_payment_plan || "Full";
  const rawCateringPaid = Number(row.catering_dp_received || 0);
  const cateringPaidAmount =
    row.catering_order_id && cateringPaymentPlan !== "DP"
      ? totalWithTax
      : rawCateringPaid;

  return {
    _id: row.id,
    id: row.id,
    orderId: row.order_code,
    orderCode: row.order_code,
    customerDetails: {
      name: row.customer_name,
      phone: row.customer_phone || "",
    },
    orderType: row.order_type || "Offline",
    // Stiker cup: "Dine In" / "Take Away" of an Offline order, "" otherwise.
    serviceType: row.service_type || "",
    stickersPrintedAt: row.stickers_printed_at || null,
    orderPlatform: row.order_platform_name || "",
    orderPlatformId: row.order_platform_meta_id || null,
    // Biaya platform (order_platforms.platform_fee); the API name stays.
    platformTax: Number(row.order_platform_fee || 0),
    orderStatus: row.order_status,
    // Modul 2: "pending" while a bahan olahan line waits for the Daily Prep.
    hppStatus: row.hpp_status || "closed",
    hppClosedAt: row.hpp_closed_at || null,
    orderDate: row.order_date,
    bills: {
      total: Number(row.subtotal || 0),
      // No longer stored (never used, no menu is taxed); kept for the struk.
      onlineOrderCharge: 0,
      tax: 0,
      totalWithTax,
      qrisFee,
      netTotal,
      dp: cateringPaidAmount,
      remainingBalance: Math.max(
        totalWithTax - cateringPaidAmount,
        0
      ),
    },
    items,
    paymentMethod: row.payment_method,
    note: row.note || "",
    cateringDetails: row.catering_order_id
      ? {
          institution: row.catering_institution || "",
          whatsapp: row.catering_whatsapp || "",
          orderDate: row.catering_order_date,
          eventDate: row.catering_event_date,
          deliveryTime: row.catering_delivery_time,
          paymentPlan: cateringPaymentPlan,
          dp: cateringPaidAmount,
          isPaid: Math.max(totalWithTax - cateringPaidAmount, 0) === 0,
          note: row.catering_note || "",
        }
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

// hppOlahan: the part of hpp_cost (per portion) from bahan olahan lines
// (order_item_costs.hpp_type 'olahan'); the rest is HPP standar.
const mapItem = (row, hppOlahan = 0) => ({
  id: row.item_key || row.id,
  _id: row.id,
  menuItemId: row.menu_item_id,
  sourceMenuItemId: row.menu_item_id,
  name: row.name,
  variant: row.variant,
  quantity: row.quantity,
  pricePerQuantity: Number(row.price_per_quantity),
  hppCost: Number(row.hpp_cost || 0),
  hpp: Number(row.hpp_cost || 0),
  hppOlahan: Number(hppOlahan || 0),
  // price is what was charged; discountAmount was taken off the line.
  discountPercent: Number(row.discount_percent || 0),
  discountAmount: Number(row.discount_amount || 0),
  price: Number(row.price),
  note: row.note || "",
  addOns: row.addOns || [],
  // Menus picked for a package's choices, per package.
  bundleChoices: row.bundleChoices || [],
  // Bahan olahan swapped in it (Nasi Daun Jeruk for Nasi Putih).
  ingredientSwaps: row.ingredientSwaps || [],
});

// Picked package menus by order item id: [{ menuItemId, name, quantity }].
const findBundleChoicesByOrderItemIds = async (db, orderItemIds) => {
  const choicesByOrderItemId = new Map();
  if (!orderItemIds.length) return choicesByOrderItemId;

  const [rows] = await db.query(
    `SELECT order_item_id, menu_item_id, menu_item_name, quantity
     FROM order_item_bundle_choices
     WHERE order_item_id IN (?)
     ORDER BY id ASC`,
    [orderItemIds]
  );
  rows.forEach((row) => {
    if (!choicesByOrderItemId.has(row.order_item_id)) {
      choicesByOrderItemId.set(row.order_item_id, []);
    }
    choicesByOrderItemId.get(row.order_item_id).push({
      menuItemId: row.menu_item_id,
      name: row.menu_item_name,
      quantity: Number(row.quantity),
    });
  });
  return choicesByOrderItemId;
};

// Bahan olahan swapped in each sold item, by order item id:
// [{ fromSemiItemId, toSemiItemId, fromName, toName, extraPrice }].
const findIngredientSwapsByOrderItemIds = async (db, orderItemIds) => {
  const swapsByOrderItemId = new Map();
  if (!orderItemIds.length) return swapsByOrderItemId;

  const [rows] = await db.query(
    `SELECT order_item_id, from_semi_item_id, to_semi_item_id, from_name, to_name, extra_price
     FROM order_item_ingredient_swaps
     WHERE order_item_id IN (?)
     ORDER BY id ASC`,
    [orderItemIds]
  );
  rows.forEach((row) => {
    if (!swapsByOrderItemId.has(row.order_item_id)) swapsByOrderItemId.set(row.order_item_id, []);
    swapsByOrderItemId.get(row.order_item_id).push({
      fromSemiItemId: row.from_semi_item_id,
      toSemiItemId: row.to_semi_item_id,
      fromName: row.from_name,
      toName: row.to_name,
      extraPrice: Number(row.extra_price || 0),
    });
  });
  return swapsByOrderItemId;
};

const findItemsByOrderIds = async (orderIds) => {
  if (!orderIds.length) return new Map();

  const [rows] = await pool.query(
    `SELECT * FROM order_items WHERE order_id IN (?) ORDER BY id ASC`,
    [orderIds]
  );
  const [olahanRows] = await pool.query(
    `SELECT c.order_item_id, SUM(c.cost) AS cost
     FROM order_item_costs c
     JOIN order_items oi ON oi.id = c.order_item_id
     WHERE oi.order_id IN (?) AND c.hpp_type = 'olahan'
     GROUP BY c.order_item_id`,
    [orderIds]
  );
  const olahanByItemId = new Map(olahanRows.map((row) => [row.order_item_id, Number(row.cost)]));
  const choicesByOrderItemId = await findBundleChoicesByOrderItemIds(
    pool,
    rows.map((row) => row.id)
  );
  const swapsByOrderItemId = await findIngredientSwapsByOrderItemIds(
    pool,
    rows.map((row) => row.id)
  );
  const itemsByOrderId = new Map();

  rows.forEach((row) => {
    if (!itemsByOrderId.has(row.order_id)) {
      itemsByOrderId.set(row.order_id, []);
    }
    itemsByOrderId.get(row.order_id).push(
      mapItem(
        {
          ...row,
          bundleChoices: choicesByOrderItemId.get(row.id) || [],
          ingredientSwaps: swapsByOrderItemId.get(row.id) || [],
        },
        olahanByItemId.get(row.id)
      )
    );
  });

  return itemsByOrderId;
};

const baseOrderQuery = `
  SELECT
    o.*,
    op.meta_data_platform_id AS order_platform_meta_id,
    op.platform_name AS order_platform_name,
    op.platform_fee AS order_platform_fee,
    cod.order_id AS catering_order_id,
    cod.institution AS catering_institution,
    cod.whatsapp AS catering_whatsapp,
    cod.order_date AS catering_order_date,
    cod.event_date AS catering_event_date,
    cod.delivery_time AS catering_delivery_time,
    cod.payment_plan AS catering_payment_plan,
    cod.dp_received AS catering_dp_received,
    cod.is_paid AS catering_is_paid,
    cod.note AS catering_note
  FROM orders o
  LEFT JOIN order_platforms op ON op.order_id = o.id
  LEFT JOIN order_catering_details cod ON cod.order_id = o.id
`;

const findAll = async () => {
  const [rows] = await pool.query(`${baseOrderQuery} ORDER BY o.created_at DESC`);
  const itemsByOrderId = await findItemsByOrderIds(rows.map((row) => row.id));
  return rows.map((row) => mapOrder(row, itemsByOrderId.get(row.id) || []));
};

const findById = async (id) => {
  const [rows] = await pool.query(`${baseOrderQuery} WHERE o.id = ? LIMIT 1`, [
    id,
  ]);
  const order = rows[0];

  if (!order) return null;

  const itemsByOrderId = await findItemsByOrderIds([order.id]);
  return mapOrder(order, itemsByOrderId.get(order.id) || []);
};

// --- writes (all run on the caller's connection) ----------------------------

// Guests are numbered per order day: Guest-1, Guest-2, ...
const countGuestOrdersOnDate = async (connection, orderDate) => {
  const [guestRows] = await connection.query(
    `SELECT COUNT(*) AS total
     FROM orders
     WHERE DATE(order_date) = DATE(${orderDate ? "?" : "CURRENT_DATE()"})
       AND (customer_name = 'Guest' OR customer_name REGEXP '^Guest-[0-9]+$')`,
    orderDate ? [orderDate] : []
  );

  return Number(guestRows[0]?.total || 0);
};

const insertOrder = async (
  connection,
  {
    customerName,
    customerPhone,
    orderType,
    serviceType,
    orderStatus,
    orderDate,
    bills,
    paymentMethod,
  }
) => {
  const orderDateExpression = orderDate
    ? "TIMESTAMP(?, CURRENT_TIME())"
    : "CURRENT_TIMESTAMP";
  const orderDateParams = orderDate ? [orderDate] : [];
  // bills.totalWithTax is what the customer paid (or the platform paid out);
  // the QRIS fee comes off it into net_total. An order is booked on another
  // day only when Online, which pays no QRIS fee.
  const paid = roundMoney(bills.totalWithTax);
  const qrisFee = qrisFeeOf({
    orderType,
    paymentMethod,
    amount: paid,
    dateKey: orderDate ? String(orderDate).slice(0, 10) : todayKey(),
  });
  // Catatan now goes on each menu (order_items.note); orders.note only holds
  // the notes of orders made before.
  const [result] = await connection.query(
    `INSERT INTO orders
      (customer_name, customer_phone, order_type, service_type, order_status, order_date, subtotal, qris_fee,
       net_total, payment_method)
     VALUES (?, ?, ?, ?, ?, ${orderDateExpression}, ?, ?, ?, ?)`,
    [
      customerName,
      customerPhone || null,
      orderType,
      serviceType || null,
      orderStatus,
      ...orderDateParams,
      roundMoney(bills.total),
      qrisFee,
      roundMoney(paid - qrisFee),
      paymentMethod,
    ]
  );

  return result.insertId;
};

const setOrderCode = (connection, orderId, orderCode) =>
  connection.query("UPDATE orders SET order_code = ? WHERE id = ?", [
    orderCode,
    orderId,
  ]);

const insertOrderPlatform = (connection, orderId, platformSnapshot) =>
  connection.query(
    `INSERT INTO order_platforms
      (order_id, meta_data_platform_id, platform_name, platform_fee)
     VALUES (?, ?, ?, ?)`,
    [
      orderId,
      platformSnapshot.id,
      platformSnapshot.name,
      platformSnapshot.tax,
    ]
  );

const insertCateringDetails = (
  connection,
  orderId,
  { cateringDetails, paymentPlan, dpReceived, isPaid }
) =>
  connection.query(
    `INSERT INTO order_catering_details
      (order_id, institution, whatsapp, order_date, event_date,
       delivery_time, payment_plan, dp_received, is_paid, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      orderId,
      cateringDetails.institution || null,
      cateringDetails.whatsapp || null,
      cateringDetails.orderDate || null,
      cateringDetails.eventDate || null,
      cateringDetails.deliveryTime || null,
      paymentPlan,
      dpReceived,
      isPaid ? 1 : 0,
      cateringDetails.note || null,
    ]
  );

const roundCents = (value) => Math.round(value * 100) / 100;

// A line discount (0-100%) arrives priced in: price is what was charged. The
// stored unit price is the charged one, so reports split revenue by it; the
// discount keeps its percent and the rupiah taken off. A free promo (Harga 0,
// Diskon 100%) takes off the normal price of the menus it gave away
// (freePromoValue, per package), so Total Promo shows what was given.
const resolveLineDiscount = (item, freePromoValue = 0) => {
  const percent = Math.min(Math.max(Number(item.discountPercent) || 0, 0), 100);
  const quantity = Number(item.quantity) || 0;
  const listUnitPrice = Number(item.pricePerQuantity) || 0;

  if (freePromoValue > 0 && quantity > 0 && !(Number(item.price) > 0)) {
    return { percent: 100, amount: roundCents(freePromoValue * quantity), unitPrice: 0 };
  }

  if (!percent || quantity <= 0) {
    return { percent: 0, amount: 0, unitPrice: item.pricePerQuantity };
  }

  const price = Number(item.price) || 0;
  return {
    percent,
    amount: roundCents(Math.max(listUnitPrice * quantity - price, 0)),
    unitPrice: roundCents(price / quantity),
  };
};

// Catatan of one menu ordered (order_items.note is VARCHAR(255)).
const toItemNote = (value) => String(value ?? "").trim().slice(0, 255) || null;

const insertOrderItem = async (connection, orderId, { item, menuItemSnapshot }) => {
  const discount = resolveLineDiscount(item, menuItemSnapshot.freePromoValue);
  const [result] = await connection.query(
    `INSERT INTO order_items
      (order_id, item_key, menu_item_id, name, variant, quantity,
       price_per_quantity, hpp_cost, discount_percent, discount_amount, price, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      orderId,
      item.id || null,
      menuItemSnapshot.menuItemId,
      item.name,
      item.variant || null,
      item.quantity,
      discount.unitPrice,
      menuItemSnapshot.hppCost,
      discount.percent,
      discount.amount,
      item.price,
      toItemNote(item.note),
    ]
  );

  return result.insertId;
};

// Per-ingredient HPP frozen at sale time (see order_item_costs).
const insertOrderItemCosts = async (connection, orderItemId, costs = []) => {
  if (!costs.length) return;

  await connection.query(
    `INSERT INTO order_item_costs
      (order_item_id, stock_item_id, semi_item_id, stock_item_name, quantity, unit, unit_cost, cost,
       hpp_type, hpp_source, is_pending)
     VALUES ?`,
    [
      costs.map((line) => [
        orderItemId,
        line.stockItemId || null,
        line.semiItemId || null,
        line.stockItemName,
        line.quantity,
        line.unit,
        line.unitCost,
        line.cost,
        line.hppType || "standar",
        "penjualan",
        Boolean(line.isPending),
      ]),
    ]
  );
};

// The HPP of one sold item, bahan by bahan (order_item_costs), for the
// rincian of a menu in the Rekap: per portion as frozen at the sale, and for
// every portion sold. null when the item does not exist.
const findItemCosts = async (orderItemId) => {
  const [[item]] = await pool.query(
    `SELECT oi.id, oi.order_id, oi.name, oi.variant, oi.quantity, oi.hpp_cost, o.order_date, o.hpp_status
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     WHERE oi.id = ?`,
    [orderItemId]
  );
  if (!item) return null;

  const [lines] = await pool.query(
    `SELECT id, stock_item_id, semi_item_id, stock_item_name, quantity, unit, unit_cost, cost,
            hpp_type, hpp_source, is_pending
     FROM order_item_costs
     WHERE order_item_id = ?
     ORDER BY id`,
    [orderItemId]
  );
  const sold = Number(item.quantity) || 0;
  const hppCost = Number(item.hpp_cost || 0);
  const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;

  return {
    id: item.id,
    orderId: item.order_id,
    orderDate: item.order_date,
    name: item.name,
    variant: item.variant || "",
    quantity: sold,
    hppCost,
    totalCost: round(hppCost * sold, 2),
    hppStatus: item.hpp_status || "closed",
    lines: lines.map((line) => ({
      id: line.id,
      stockItemId: line.stock_item_id,
      semiItemId: line.semi_item_id,
      name: line.stock_item_name,
      hppType: line.hpp_type,
      source: line.hpp_source,
      isPending: Boolean(line.is_pending),
      quantity: Number(line.quantity),
      unit: line.unit,
      unitCost: Number(line.unit_cost),
      cost: Number(line.cost),
      totalQuantity: round(Number(line.quantity) * sold, 3),
      totalCost: round(Number(line.cost) * sold, 2),
    })),
  };
};

// A nota with a bahan olahan line waits for the Daily Prep; any other has its
// final HPP at the sale.
const setHppStatus = (connection, id, hppStatus) =>
  connection.query(
    `UPDATE orders
     SET hpp_status = ?, hpp_closed_at = CASE WHEN ? = 'closed' THEN NOW() ELSE NULL END
     WHERE id = ?`,
    [hppStatus, hppStatus, id]
  );

const insertOrderItemBundleChoices = async (connection, orderItemId, choices = []) => {
  if (!choices.length) return;

  await connection.query(
    `INSERT INTO order_item_bundle_choices
      (order_item_id, menu_item_id, menu_item_name, quantity)
     VALUES ?`,
    [choices.map((choice) => [orderItemId, choice.menuItemId, choice.name, choice.quantity])]
  );
};

const insertOrderItemIngredientSwaps = async (connection, orderItemId, swaps = []) => {
  if (!swaps.length) return;

  await connection.query(
    `INSERT INTO order_item_ingredient_swaps
      (order_item_id, from_semi_item_id, to_semi_item_id, from_name, to_name, extra_price)
     VALUES ?`,
    [
      swaps.map((swap) => [
        orderItemId,
        swap.fromSemiItemId,
        swap.toSemiItemId,
        swap.fromName,
        swap.toName,
        swap.extraPrice || 0,
      ]),
    ]
  );
};

const updateStatus = (connection, id, orderStatus) =>
  connection.query("UPDATE orders SET order_status = ? WHERE id = ?", [
    orderStatus,
    id,
  ]);

// Stiker cup: the first time the barista's printer printed the order's
// stickers; a reprint keeps it.
const markStickersPrinted = async (id) => {
  const [result] = await pool.query(
    "UPDATE orders SET stickers_printed_at = COALESCE(stickers_printed_at, CURRENT_TIMESTAMP) WHERE id = ?",
    [id]
  );

  return result.affectedRows > 0;
};

// Marking paid settles the full total; marking unpaid keeps dp_received.
const setCateringPaidStatus = async (connection, id, isPaid) => {
  const [result] = await connection.query(
    `UPDATE order_catering_details cod
     JOIN orders o ON o.id = cod.order_id
     SET
       cod.is_paid = ?,
       cod.dp_received = CASE
         WHEN ? = 1 THEN ${paidAmountSql("o")}
         ELSE cod.dp_received
       END
     WHERE cod.order_id = ?`,
    [isPaid ? 1 : 0, isPaid ? 1 : 0, id]
  );

  return result.affectedRows > 0;
};

// Payments are capped at the order total; reaching it marks the order paid.
const addCateringPayment = async (connection, id, amount) => {
  const [result] = await connection.query(
    `UPDATE order_catering_details cod
     JOIN orders o ON o.id = cod.order_id
     SET
       cod.dp_received = LEAST(cod.dp_received + ?, ${paidAmountSql("o")}),
       cod.is_paid = CASE
         WHEN LEAST(cod.dp_received + ?, ${paidAmountSql("o")}) >= ${paidAmountSql("o")}
         THEN 1
         ELSE 0
       END
     WHERE cod.order_id = ?`,
    [amount, amount, id]
  );

  return result.affectedRows > 0;
};

const orderExists = async (connection, id) => {
  const [orderRows] = await connection.query(
    "SELECT id FROM orders WHERE id = ? LIMIT 1",
    [id]
  );

  return orderRows.length > 0;
};

const findItemsForStockRestore = async (connection, id) => {
  const [itemRows] = await connection.query(
    `SELECT
       id AS orderItemId,
       item_key AS id,
       menu_item_id AS menuItemId,
       quantity
     FROM order_items
     WHERE order_id = ?`,
    [id]
  );
  const orderItemIds = itemRows.map((row) => row.orderItemId);
  const choicesByOrderItemId = await findBundleChoicesByOrderItemIds(connection, orderItemIds);
  const swapsByOrderItemId = await findIngredientSwapsByOrderItemIds(connection, orderItemIds);

  return itemRows.map((row) => ({
    ...row,
    bundleChoices: choicesByOrderItemId.get(row.orderItemId) || [],
    ingredientSwaps: swapsByOrderItemId.get(row.orderItemId) || [],
  }));
};

const deleteOrder = async (connection, id) => {
  const [result] = await connection.query("DELETE FROM orders WHERE id = ?", [
    id,
  ]);

  return result.affectedRows > 0;
};

module.exports = {
  addCateringPayment,
  countGuestOrdersOnDate,
  deleteOrder,
  findAll,
  findById,
  findCustomerName,
  findCustomerSuggestions,
  findItemCosts,
  findItemsForStockRestore,
  insertCateringDetails,
  insertOrder,
  insertOrderItem,
  insertOrderItemBundleChoices,
  insertOrderItemCosts,
  insertOrderItemIngredientSwaps,
  setHppStatus,
  insertOrderPlatform,
  markStickersPrinted,
  orderExists,
  setCateringPaidStatus,
  setOrderCode,
  updateStatus,
};
