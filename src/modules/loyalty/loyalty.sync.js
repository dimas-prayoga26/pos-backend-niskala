// Stamps loyalty missed. An order saved while the loyalty app was down (or
// too slow) keeps orders.loyalty_synced_at NULL and is sent again here every
// 5 minutes, oldest first, for the last LOYALTY_SYNC_DAYS days. Replaces the
// loyalty app's loyalty:sync-stamps, which read the POS database. Loyalty
// stamps an order once per outlet, so sending one again is harmless.
const config = require("../../config/env");
const logger = require("../../shared/logger");
const orderLoyalty = require("../orders/order.loyalty");
const client = require("./loyalty.client");
const loyaltyService = require("./loyalty.service");

const RUN_EVERY_MS = 5 * 60 * 1000;
// A run sends at most this many; the rest wait for the next one.
const BATCH_SIZE = 100;

// One run: { sent, refused, failed, stopped, pending }; null when skipped
// (no loyalty key, stamp card off, or LOYALTY_SYNC_DAYS 0). Loyalty
// unreachable stops the run: the next one tries again.
// deps: { orders, fetchImpl, connection, days } for unit tests.
const syncPendingStamps = async (deps = {}) => {
  const days = deps.days ?? config.loyalty.syncDays;
  if (!days) return null;
  if (!deps.connection && !(await client.isConfigured())) return null;
  if ((await loyaltyService.isProgramActive(deps)) === false) return null;

  const orders = deps.orders || orderLoyalty;
  const orderIds = await orders.findUnsyncedLoyaltyOrderIds({ days, limit: BATCH_SIZE });
  const result = { sent: 0, refused: 0, failed: 0, stopped: false, pending: orderIds.length };

  for (const orderId of orderIds) {
    try {
      // The cashier of an order sent again is not known.
      await loyaltyService.stampOrder(orderId, null, deps);
      result.sent += 1;
    } catch (error) {
      if (error instanceof client.LoyaltyUnavailableError) {
        result.stopped = true;
        break;
      }
      if (loyaltyService.isRuleRefusal(error)) {
        result.refused += 1;
      } else {
        result.failed += 1;
        logger.warn("Loyalty stamp not sent again", { orderId, reason: error.reason || "", error: error.message });
      }
    }
  }

  return result;
};

// Every RUN_EVERY_MS, starting now; a run still going skips the next tick.
const startLoyaltySync = () => {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const result = await syncPendingStamps();
      if (result && (result.sent || result.refused || result.failed || result.stopped)) {
        logger.info("Loyalty stamps sent again", result);
      }
    } catch (error) {
      logger.error(`Sinkron stamp loyalty gagal: ${error.message}`, { stack: error.stack });
    } finally {
      running = false;
    }
  };
  run();
  return setInterval(run, RUN_EVERY_MS);
};

module.exports = { BATCH_SIZE, RUN_EVERY_MS, startLoyaltySync, syncPendingStamps };
