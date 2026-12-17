// Order lifecycle. Creating or deleting an order moves ingredient stock in the
// same transaction; orders on a date that has a daily recap are read-only.
const { pool } = require("../../infrastructure/database/pool");
const logger = require("../../shared/logger");
const { syncOrderIncome } = require("../paymentSources/paymentSource.orderIncome");
const { resolveOrderBundleChoices } = require("../menu/menu.bundles");
const { resolveOrderIngredientSwaps } = require("../menu/menu.ingredientSwaps");
const { serviceScopeOf } = require("../menu/menu.recipeLines");
const {
  deductIngredientStock,
  restoreIngredientStock,
} = require("../stock/stock.movements");
const {
  acquireMonthlyOrderCodeLock,
  createMonthlyOrderCode,
  releaseMonthlyOrderCodeLock,
} = require("./order.code");
const { CREW_ORDER_TYPE, toCrewOrder } = require("./order.crew");
const { getSourceMenuItemId, toRecipeLines } = require("./order.items");
const {
  assertNoDailyRecapForDate,
  assertOrderIsNotRecapped,
} = require("./order.recapLock");
const Order = require("./order.repository");
const { findMenuItemSnapshot, findPlatformSnapshot } = require("./order.snapshots");
const { HPP_CLOSED, HPP_PENDING, allocateBatchCosts, coveredSemiIds, dayOf } = require("./order.hpp");
const { normalizeOrderDateInput, normalizeServiceType } = require("./order.validation");

const CLOSED_DAY_MESSAGE =
  "Rekap harian tanggal ini sudah dibuat. Pesanan baru tidak bisa ditambahkan ke tanggal yang sudah closing.";

const resolveCustomerName = async (connection, customerDetails, orderDate) => {
  const customerName = String(customerDetails.name || "").trim();

  if (customerName && customerName.toLowerCase() !== "guest") return customerName;

  const guestCount = await Order.countGuestOrdersOnDate(connection, orderDate);
  return `Guest-${guestCount + 1}`;
};

// Full plans are paid in full at creation; DP plans record the down payment.
const buildCateringPayment = (cateringDetails, bills) => {
  const paymentPlan = cateringDetails.paymentPlan || "Full";
  const dpReceived =
    paymentPlan === "Full"
      ? Number(bills.totalWithTax || 0)
      : Number(cateringDetails.dp || 0);
  const isPaid =
    Boolean(cateringDetails.isPaid) ||
    dpReceived >= Number(bills.totalWithTax || 0);

  return { cateringDetails, paymentPlan, dpReceived, isPaid };
};

const create = async (requestedOrder) => {
  // Konsumsi Crew is checked and made free before anything is touched.
  const orderData =
    requestedOrder?.orderType === CREW_ORDER_TYPE ? toCrewOrder(requestedOrder) : requestedOrder;
  const connection = await pool.getConnection();
  let orderCodeLockName = null;

  try {
    await connection.beginTransaction();

    const {
      customerDetails,
      orderType = "Offline",
      serviceType,
      orderPlatformId,
      orderPlatform,
      platformTax,
      orderDate,
      orderStatus,
      bills,
      items: requestedItems = [],
      paymentMethod,
      cateringDetails,
      allowNegativeStock = false,
    } = orderData;
    // Only online orders may be booked on another day; others use "now".
    const effectiveOrderDate =
      orderType === "Online" ? normalizeOrderDateInput(orderDate) : null;

    orderCodeLockName = await acquireMonthlyOrderCodeLock(
      connection,
      effectiveOrderDate
    );

    await assertNoDailyRecapForDate(
      connection,
      effectiveOrderDate ? "?" : "CURRENT_DATE()",
      effectiveOrderDate ? [effectiveOrderDate] : [],
      CLOSED_DAY_MESSAGE
    );

    // Packages with choices carry the menus the cashier picked, and any menu
    // the bahan olahan swapped (Nasi Daun Jeruk for Nasi Putih), checked here.
    const items = [];
    for (const item of requestedItems) {
      const menuItemId = getSourceMenuItemId(item);
      const bundleChoices = await resolveOrderBundleChoices(
        connection,
        menuItemId,
        item.bundleChoices
      );
      const ingredientSwaps = await resolveOrderIngredientSwaps(
        connection,
        menuItemId,
        item.ingredientSwaps
      );
      items.push({ ...item, bundleChoices, ingredientSwaps });
    }

    // Dine In / Take Away bahan follow the order's kind.
    const service = serviceScopeOf({ orderType, serviceType: normalizeServiceType(serviceType, orderType) });
    await deductIngredientStock(connection, toRecipeLines(items), { allowNegativeStock, service });

    const customerName = await resolveCustomerName(
      connection,
      customerDetails,
      effectiveOrderDate
    );

    const platformSnapshot =
      orderType === "Online"
        ? await findPlatformSnapshot(connection, {
            platformId: orderPlatformId,
            platformName: orderPlatform,
            platformTax,
          })
        : null;

    const orderId = await Order.insertOrder(connection, {
      customerName,
      customerPhone:
        orderType === "Offline"
          ? String(customerDetails.phone || "").trim()
          : "",
      orderType,
      serviceType: normalizeServiceType(serviceType, orderType),
      orderStatus,
      orderDate: effectiveOrderDate,
      bills,
      paymentMethod,
    });

    const orderCode = await createMonthlyOrderCode(connection, orderId);
    await Order.setOrderCode(connection, orderId, orderCode);

    if (platformSnapshot) {
      await Order.insertOrderPlatform(connection, orderId, platformSnapshot);
    }

    if (cateringDetails) {
      await Order.insertCateringDetails(
        connection,
        orderId,
        buildCateringPayment(cateringDetails, bills)
      );
    }

    const batchIds = new Set();
    for (const item of items) {
      const menuItemSnapshot = await findMenuItemSnapshot(
        connection,
        getSourceMenuItemId(item),
        { choices: item.bundleChoices, swaps: item.ingredientSwaps, service }
      );

      const orderItemId = await Order.insertOrderItem(connection, orderId, {
        item,
        menuItemSnapshot,
      });
      await Order.insertOrderItemCosts(connection, orderItemId, menuItemSnapshot.costs);
      await Order.insertOrderItemBundleChoices(connection, orderItemId, item.bundleChoices);
      await Order.insertOrderItemIngredientSwaps(connection, orderItemId, item.ingredientSwaps);
      menuItemSnapshot.costs
        .filter((line) => line.isPending && line.semiItemId)
        .forEach((line) => batchIds.add(Number(line.semiItemId)));
    }

    // Modul 2: barang standar have their final HPP now, and so do bahan
    // olahan whose stock covers the sale (the day's cooking cost, else the
    // stock's). Those sold short of stock wait for the Daily Prep (Pending Flag).
    const semiIds = [...batchIds];
    const covered = await coveredSemiIds(connection, semiIds);
    const waiting = semiIds.filter((id) => !covered.includes(id));
    await Order.setHppStatus(connection, orderId, waiting.length ? HPP_PENDING : HPP_CLOSED);
    if (semiIds.length) {
      const date = await dayOf(connection, "orders", orderId, "order_date");
      if (covered.length) {
        await allocateBatchCosts(connection, { date, orderId, semiItemIds: covered, finalize: true });
      }
      if (waiting.length) {
        await allocateBatchCosts(connection, { date, orderId, semiItemIds: waiting });
      }
    }

    // Saldo masuk of its payment source (Uang Tunai / Rek. Penjualan). A
    // ledger problem must not stop the sale: undone alone and logged.
    await connection.query("SAVEPOINT order_income");
    try {
      await syncOrderIncome(connection, orderId);
    } catch (error) {
      await connection.query("ROLLBACK TO SAVEPOINT order_income");
      logger.error("Saldo masuk penjualan gagal dicatat", { orderId, error: error.message });
    }

    await connection.commit();
    return await Order.findById(orderId);
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    // The code lock is released only after commit so the next order sees this code.
    await releaseMonthlyOrderCodeLock(connection, orderCodeLockName);
    connection.release();
  }
};

// Runs a single-statement update on a checked-out connection after the recap lock check.
const withOpenOrder = async (id, update) => {
  const connection = await pool.getConnection();

  try {
    await assertOrderIsNotRecapped(connection, id);
    return await update(connection);
  } finally {
    connection.release();
  }
};

const updateStatus = (id, orderStatus) =>
  withOpenOrder(id, async (connection) => {
    await Order.updateStatus(connection, id, orderStatus);
    return Order.findById(id);
  });

// A catering payment changes what came in, and so the saldo masuk: both in
// one transaction.
const withIncomeSync = async (connection, id, change) => {
  await connection.beginTransaction();
  try {
    const updated = await change();
    if (updated) await syncOrderIncome(connection, id);
    await connection.commit();
    return updated ? Order.findById(id) : null;
  } catch (error) {
    await connection.rollback();
    throw error;
  }
};

const updateCateringPaidStatus = (id, isPaid) =>
  withOpenOrder(id, (connection) =>
    withIncomeSync(connection, id, () => Order.setCateringPaidStatus(connection, id, isPaid))
  );

const addCateringPayment = (id, amount) =>
  withOpenOrder(id, (connection) =>
    withIncomeSync(connection, id, () => Order.addCateringPayment(connection, id, amount))
  );

// Stiker cup: not a change to the sale, so a recapped day's order can be
// reprinted too. null when there is no such order.
const markStickersPrinted = async (id) =>
  (await Order.markStickersPrinted(id)) ? Order.findById(id) : null;

// Deleting an order returns its ingredients to stock (recomputed from the current recipe).
const remove = async (id) => {
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    if (!(await Order.orderExists(connection, id))) {
      await connection.rollback();
      return false;
    }

    await assertOrderIsNotRecapped(connection, id);

    const itemRows = await Order.findItemsForStockRestore(connection, id);
    const [[kind = {}]] = await connection.query(
      "SELECT order_type AS orderType, service_type AS serviceType FROM orders WHERE id = ?",
      [id]
    );
    await restoreIngredientStock(connection, toRecipeLines(itemRows), { service: serviceScopeOf(kind) });

    // Its saldo masuk goes back out before the order (and the link) is gone.
    await syncOrderIncome(connection, id, { removed: true });
    const deleted = await Order.deleteOrder(connection, id);

    await connection.commit();
    return deleted;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

module.exports = {
  addCateringPayment,
  create,
  findAll: Order.findAll,
  findById: Order.findById,
  findCustomerName: Order.findCustomerName,
  findCustomerSuggestions: Order.findCustomerSuggestions,
  findItemCosts: Order.findItemCosts,
  markStickersPrinted,
  remove,
  updateCateringPaidStatus,
  updateStatus,
};
