// Set before config/env.js is loaded (dotenv never overrides these).
process.env.LOYALTY_API_URL = "http://loyalty.test/api/pos/";
process.env.LOYALTY_API_TOKEN = "unit-token";
process.env.LOYALTY_TIMEOUT_MS = "500";
process.env.LOYALTY_SYNC_DAYS = "2";

const assert = require("node:assert/strict");
const { afterEach, beforeEach, describe, it } = require("node:test");
const client = require("../../src/modules/loyalty/loyalty.client");
const loyalty = require("../../src/modules/loyalty/loyalty.service");
const { syncPendingStamps } = require("../../src/modules/loyalty/loyalty.sync");

const { LoyaltyRefusedError, LoyaltyUnavailableError } = client;

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// A fetch that records its calls and answers with `reply`.
const fakeFetch = (reply) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    return typeof reply === "function" ? reply(url, init) : reply;
  };
  return { calls, deps: { fetchImpl } };
};

// An order as order.loyalty reads it from the POS database (DECIMAL and
// SUM come back as text): one Kategori Promo line of 12.500.
const orderRow = (overrides = {}) => ({
  id: 41,
  order_code: "2612-0042",
  order_type: "Offline",
  order_date: "2026-12-09 14:05:00",
  customer_name: "Sinta ",
  customer_phone: " 081234567890",
  total_with_tax: "125000.00",
  lines_total: "137500.00",
  bundle_lines_total: "12500.00",
  bundle_lines: "1",
  ...overrides,
});

// A fake order.loyalty: the orders it has, the ones marked synced, and the
// unsynced ones the sync job is given (oldest first).
const fakeOrders = (rows = [orderRow()], unsynced = []) => {
  const synced = [];
  const asked = [];
  return {
    synced,
    asked,
    orders: {
      findLoyaltyOrder: async (id) => rows.find((row) => Number(row.id) === Number(id)) || null,
      markLoyaltySynced: async (id) => {
        synced.push(Number(id));
      },
      findUnsyncedLoyaltyOrderIds: async (options) => {
        asked.push(options);
        return unsynced;
      },
    },
  };
};

const quietly = async (run) => {
  const originalLog = console.log;
  console.log = () => {};
  try {
    return await run();
  } finally {
    console.log = originalLog;
  }
};

describe("loyalty client", () => {
  it("looks a customer up with the shared token, phone in the path", async () => {
    const { calls, deps } = fakeFetch(jsonResponse(200, { registered: false, phone: "6281234567890" }));

    const data = await loyalty.lookupCustomer(" +62 812-3456-7890 ", deps);

    assert.deepEqual(data, { registered: false, phone: "6281234567890" });
    assert.equal(calls[0].url, "http://loyalty.test/api/pos/customers/%2B62%20812-3456-7890");
    assert.equal(calls[0].init.method, "GET");
    assert.equal(calls[0].init.headers.Authorization, "Bearer unit-token");
  });

  it("looks a scanned voucher QR up; anything else is refused without a call", async () => {
    const voucher = { status: "ready", ready: true, reward: { id: 3, stamps: 5 } };
    const { calls, deps } = fakeFetch(jsonResponse(200, voucher));

    assert.deepEqual(await loyalty.lookupVoucher(" NSKV1.NSK-000001-01.5.29872800.0123456789abcdef ", deps), voucher);
    assert.equal(calls[0].url, "http://loyalty.test/api/pos/vouchers/NSKV1.NSK-000001-01.5.29872800.0123456789abcdef");
    assert.equal(calls[0].init.method, "GET");

    for (const code of ["", "https://example.com/x", "../program", "a b"]) {
      await assert.rejects(loyalty.lookupVoucher(code, deps), (error) => {
        assert.ok(error instanceof LoyaltyRefusedError);
        assert.equal(error.statusCode, 404);
        assert.equal(error.reason, "invalid_voucher");
        return true;
      });
    }
    assert.equal(calls.length, 1);
  });

  it("passes the loyalty app's 404 for an unknown voucher on as a refusal", async () => {
    const { deps } = fakeFetch(
      jsonResponse(404, { message: "QR ini bukan voucher Stamp Card Niskala.", reason: "invalid_voucher" })
    );

    await assert.rejects(loyalty.lookupVoucher("NSKV1.X.5.29872800.0000000000000000", deps), (error) => {
      assert.ok(error instanceof LoyaltyRefusedError);
      assert.equal(error.reason, "invalid_voucher");
      return true;
    });
  });

  it("sends a stamp with the order's facts read from the POS database and the cashier", async () => {
    const { calls, deps } = fakeFetch(jsonResponse(201, { stamped: true }));
    const { orders, synced } = fakeOrders();

    assert.deepEqual(await loyalty.stampOrder(41, { id: 5, name: "fuad" }, { ...deps, orders }), { stamped: true });

    assert.equal(calls[0].url, "http://loyalty.test/api/pos/stamps");
    assert.equal(calls[0].init.method, "POST");
    assert.deepEqual(calls[0].body, {
      order_id: 41,
      order_code: "2612-0042",
      order_type: "Offline",
      order_date: "2026-12-09 14:05:00",
      customer_phone: "081234567890",
      customer_name: "Sinta",
      total_with_tax: 125000,
      lines_total: 137500,
      bundle_lines_total: 12500,
      bundle_lines: 1,
      cashier_id: 5,
      cashier_name: "fuad",
    });
    // Loyalty answered: not sent again.
    assert.deepEqual(synced, [41]);
  });

  it("sends no stamp for an order that is gone", async () => {
    const { calls, deps } = fakeFetch(jsonResponse(201, {}));
    const { orders, synced } = fakeOrders([]);

    assert.equal(await loyalty.stampOrder(41, null, { ...deps, orders }), null);
    assert.equal(calls.length, 0);
    assert.deepEqual(synced, []);
  });

  it("writes the order date as WIB wall clock text", () => {
    assert.equal(loyalty.toWibDateTime("2026-12-09 14:05:00"), "2026-12-09 14:05:00");
    assert.equal(loyalty.toWibDateTime("2026-12-09T14:05:00.000"), "2026-12-09 14:05:00");
    // A Date (another driver setup) is the same instant in Asia/Jakarta.
    assert.equal(loyalty.toWibDateTime(new Date("2026-12-09T07:05:00Z")), "2026-12-09 14:05:00");
    assert.equal(loyalty.toWibDateTime(new Date("2026-12-08T17:30:09Z")), "2026-12-09 00:30:09");
  });

  it("takes the cashier from the signed-in POS user", () => {
    assert.deepEqual(loyalty.cashierOf({ _id: 5, id: 5, name: " fuad " }), { id: 5, name: "fuad" });
    assert.deepEqual(loyalty.cashierOf({ _id: 7 }), { id: 7, name: null });
    assert.deepEqual(loyalty.cashierOf(undefined), { id: null, name: null });
  });

  it("redeems a reward by its id with the cashier and the order, or by its stamp from an older screen", async () => {
    const { calls, deps } = fakeFetch(jsonResponse(201, { redeemed: { reward_id: 3 } }));

    await loyalty.redeemReward(
      { phone: "0812", rewardId: 3, rewardStamps: 5, cashierId: 7, cashierName: "fuad", orderId: 88, orderCode: "2612-0042" },
      deps
    );
    await loyalty.redeemReward({ phone: "0812", rewardStamps: 5, cashierId: 7 }, deps);

    assert.equal(calls[0].url, "http://loyalty.test/api/pos/redemptions");
    assert.deepEqual(calls[0].body, {
      phone: "0812",
      reward_id: 3,
      cashier_id: 7,
      cashier_name: "fuad",
      order_id: 88,
      order_code: "2612-0042",
    });
    assert.deepEqual(calls[1].body, { phone: "0812", reward_stamps: 5, cashier_id: 7 });
  });

  it("reads and changes Program Promo: the stamp card, its rules and its rewards", async () => {
    const program = { code: "stamp_card", active: true, rewards: [] };
    const { calls, deps } = fakeFetch(() => jsonResponse(200, program));

    assert.deepEqual(await loyalty.getProgram(deps), program);
    await loyalty.setProgram({ active: false }, deps);
    await loyalty.setProgram({ stamps_per_card: 12, min_order_total: 30000, max_stamps_per_day: 0 }, deps);
    await loyalty.addReward({ stamps: 3, label: "Snack gratis", short: "", kind: "" }, deps);
    await loyalty.addReward({ stamps: 4, label: "Roti gratis", short: "Roti", kind: "bun" }, deps);
    await loyalty.updateReward(12, { active: false }, deps);
    await loyalty.updateReward(12, { stamps: 6, kind: "drink" }, deps);
    await loyalty.deleteReward(12, deps);

    assert.deepEqual(
      calls.map((call) => [call.init.method, call.url, call.body]),
      [
        ["GET", "http://loyalty.test/api/pos/program", undefined],
        ["PUT", "http://loyalty.test/api/pos/program", { active: false }],
        ["PUT", "http://loyalty.test/api/pos/program", { stamps_per_card: 12, min_order_total: 30000, max_stamps_per_day: 0 }],
        ["POST", "http://loyalty.test/api/pos/rewards", { stamps: 3, label: "Snack gratis" }],
        ["POST", "http://loyalty.test/api/pos/rewards", { stamps: 4, label: "Roti gratis", short: "Roti", kind: "bun" }],
        ["PUT", "http://loyalty.test/api/pos/rewards/12", { active: false }],
        ["PUT", "http://loyalty.test/api/pos/rewards/12", { stamps: 6, kind: "drink" }],
        ["DELETE", "http://loyalty.test/api/pos/rewards/12", undefined],
      ]
    );
  });

  it("reads the redemption and stamp histories and the members page by page, searched by phone or outlet", async () => {
    const history = { data: [{ id: 3 }], meta: { page: 2, per_page: 10, total: 11, last_page: 2 } };
    const { calls, deps } = fakeFetch(() => jsonResponse(200, history));

    assert.deepEqual(await loyalty.listRedemptions({ page: 2, perPage: 10, q: " 0812 " }, deps), history);
    await loyalty.listRedemptions({}, deps);
    assert.deepEqual(await loyalty.listStamps({ page: 3, perPage: 5, q: "NSK" }, deps), history);
    await loyalty.listStamps(undefined, deps);
    await loyalty.listStamps({ page: 1, perPage: 20, outlet: " VOKASI " }, deps);
    assert.deepEqual(await loyalty.listMembers({ page: 2, perPage: 20, q: "Dimas" }, deps), history);

    assert.deepEqual(
      calls.map((call) => [call.init.method, call.url]),
      [
        ["GET", "http://loyalty.test/api/pos/redemptions?page=2&per_page=10&q=0812"],
        ["GET", "http://loyalty.test/api/pos/redemptions?page=1&per_page=20"],
        ["GET", "http://loyalty.test/api/pos/stamps?page=3&per_page=5&q=NSK"],
        ["GET", "http://loyalty.test/api/pos/stamps?page=1&per_page=20"],
        ["GET", "http://loyalty.test/api/pos/stamps?page=1&per_page=20&outlet=VOKASI"],
        ["GET", "http://loyalty.test/api/pos/members?page=2&per_page=20&q=Dimas"],
      ]
    );
  });

  it("resets a member's PIN by their id", async () => {
    const { calls, deps } = fakeFetch(jsonResponse(200, { id: 9, own_pin: false }));

    assert.deepEqual(await loyalty.resetMemberPin(9, deps), { id: 9, own_pin: false });
    assert.deepEqual(
      calls.map((call) => [call.init.method, call.url, call.body]),
      [["POST", "http://loyalty.test/api/pos/members/9/reset-pin", undefined]]
    );
  });

  it("passes a rule refusal on with its message and reason", async () => {
    const { deps } = fakeFetch(
      jsonResponse(422, { message: "Minuman gratis belum bisa ditukar.", reason: "reward_not_ready" })
    );

    await assert.rejects(
      loyalty.redeemReward({ phone: "0812", rewardStamps: 5 }, deps),
      (error) =>
        error instanceof LoyaltyRefusedError &&
        error.statusCode === 422 &&
        error.reason === "reward_not_ready" &&
        error.message === "Minuman gratis belum bisa ditukar."
    );
  });

  it("passes loyalty's field errors on, e.g. a reward position already used", async () => {
    const errors = { stamps: ["Posisi stamp ke-5 sudah dipakai hadiah lain."] };
    const { deps } = fakeFetch(jsonResponse(422, { message: "Posisi stamp ke-5 sudah dipakai hadiah lain.", errors }));

    await assert.rejects(loyalty.addReward({ stamps: 5, label: "Roti" }, deps), (error) => {
      assert.ok(error instanceof LoyaltyRefusedError);
      assert.equal(error.statusCode, 422);
      assert.deepEqual(error.details, errors);
      return true;
    });
  });

  it("passes the HQ-only refusal (403 with a reason) on to the admin", async () => {
    const { deps } = fakeFetch(
      jsonResponse(403, { message: "Hanya outlet pusat yang bisa mengubah aturan Stamp Card.", reason: "not_hq" })
    );

    await assert.rejects(loyalty.setProgram({ stamps_per_card: 12 }, deps), (error) => {
      assert.ok(error instanceof LoyaltyRefusedError);
      assert.equal(error.statusCode, 403);
      assert.equal(error.reason, "not_hq");
      assert.equal(error.message, "Hanya outlet pusat yang bisa mengubah aturan Stamp Card.");
      return true;
    });
  });

  it("treats a wrong token, a bare 403, too many calls, a server error or no answer as unavailable", async () => {
    for (const reply of [
      jsonResponse(401, { message: "Token tidak valid." }),
      jsonResponse(403, { message: "Forbidden." }),
      jsonResponse(429, { message: "Too Many Attempts." }),
      jsonResponse(500, {}),
      () => Promise.reject(new TypeError("fetch failed")),
    ]) {
      const { deps } = fakeFetch(reply);
      await assert.rejects(loyalty.lookupCustomer("0812", deps), LoyaltyUnavailableError);
    }
  });
});

describe("loyalty stamp after an order", () => {
  const order = { id: 41, orderType: "Offline", customerDetails: { phone: "0812-3456-7890" } };
  const cashier = { _id: 3, id: 3, name: "Kasir Pagi" };
  // A fetch answering /program with the stamp card on or off, /stamps with 201.
  const loyaltyApp = (active) =>
    fakeFetch((url) =>
      url.endsWith("/program") ? jsonResponse(200, { code: "stamp_card", active }) : jsonResponse(201, { stamped: true })
    );
  const urlsOf = (calls) => calls.map((call) => `${call.init.method} ${call.url.replace("http://loyalty.test/api/pos", "")}`);

  beforeEach(() => loyalty.forgetProgramState());

  it("asks for a stamp only for Offline orders with a phone", () => {
    assert.equal(loyalty.shouldStamp(order), true);
    assert.equal(loyalty.shouldStamp({ ...order, customerDetails: { phone: " " } }), false);
    assert.equal(loyalty.shouldStamp({ ...order, orderType: "Online" }), false);
    assert.equal(loyalty.shouldStamp({ ...order, orderType: "Crew" }), false);
  });

  it("never fails the order when loyalty is down, and leaves it to be sent again", async () => {
    const { calls, deps } = fakeFetch(() => Promise.reject(new TypeError("fetch failed")));
    const { orders, synced } = fakeOrders();

    assert.equal(await quietly(() => loyalty.stampOrderInBackground(order, cashier, { ...deps, orders })), null);
    // The stamp card can't be read either: the stamp is still asked for.
    assert.deepEqual(urlsOf(calls), ["GET /program", "POST /stamps"]);
    assert.equal(calls[1].body.order_id, 41);
    assert.equal(calls[1].body.cashier_id, 3);
    assert.equal(calls[1].body.cashier_name, "Kasir Pagi");
    assert.deepEqual(synced, []);

    const skipped = fakeFetch(jsonResponse(201, {}));
    assert.equal(await loyalty.stampOrderInBackground({ ...order, orderType: "Online" }, cashier, skipped.deps), null);
    assert.equal(skipped.calls.length, 0);
  });

  it("is done with an order loyalty refused by a rule, not with one it could not read", async () => {
    const refusing = fakeFetch((url) =>
      url.endsWith("/program")
        ? jsonResponse(200, { active: true })
        : jsonResponse(422, { message: "Belanja minimal Rp 25.000.", reason: "below_minimum" })
    );
    const refused = fakeOrders();
    assert.equal(await quietly(() => loyalty.stampOrderInBackground(order, cashier, { ...refusing.deps, orders: refused.orders })), null);
    assert.deepEqual(refused.synced, [41]);

    // A validation error (no reason): sent again once fixed.
    const unreadable = fakeFetch(jsonResponse(422, { message: "The order date field is required.", errors: {} }));
    const kept = fakeOrders();
    await assert.rejects(loyalty.stampOrder(41, null, { ...unreadable.deps, orders: kept.orders }), LoyaltyRefusedError);
    assert.deepEqual(kept.synced, []);
  });

  it("sends no stamp while the stamp card is off in Program Promo, and never later", async () => {
    const { calls, deps } = loyaltyApp(false);
    const { orders, synced } = fakeOrders([orderRow(), orderRow({ id: 42 })]);

    assert.equal(await loyalty.stampOrderInBackground(order, cashier, { ...deps, orders }), null);
    assert.equal(await loyalty.stampOrderInBackground({ ...order, id: 42 }, cashier, { ...deps, orders }), null);

    // Read once, remembered for the next order; no stamp asked.
    assert.deepEqual(urlsOf(calls), ["GET /program"]);
    assert.deepEqual(synced, [41, 42]);
  });

  it("stamps while the stamp card is on, reading it once", async () => {
    const { calls, deps } = loyaltyApp(true);
    const { orders, synced } = fakeOrders([orderRow(), orderRow({ id: 42 })]);

    assert.deepEqual(await loyalty.stampOrderInBackground(order, cashier, { ...deps, orders }), { stamped: true });
    await loyalty.stampOrderInBackground({ ...order, id: 42 }, cashier, { ...deps, orders });

    assert.deepEqual(urlsOf(calls), ["GET /program", "POST /stamps", "POST /stamps"]);
    assert.deepEqual(synced, [41, 42]);
  });

  it("follows the switch made in Program Promo without asking again", async () => {
    const { calls, deps } = loyaltyApp(false);
    const { orders } = fakeOrders();

    await loyalty.setProgram({ active: false }, deps);
    await loyalty.stampOrderInBackground(order, cashier, { ...deps, orders });

    assert.deepEqual(urlsOf(calls), ["PUT /program"]);
  });
});

describe("loyalty stamps sent again (sync job)", () => {
  const rows = [orderRow({ id: 10 }), orderRow({ id: 11 }), orderRow({ id: 12 }), orderRow({ id: 13 })];
  // Loyalty with the stamp card on, answering each order's stamp as given.
  const loyaltyApp = (answers) =>
    fakeFetch((url, init) => {
      if (url.endsWith("/program")) return jsonResponse(200, { active: answers.active ?? true });
      const { order_id: orderId } = JSON.parse(init.body);
      const answer = answers[orderId] || jsonResponse(201, { stamped: true });
      return typeof answer === "function" ? answer() : answer;
    });
  const stampedIds = (calls) => calls.filter((call) => call.url.endsWith("/stamps")).map((call) => call.body.order_id);

  beforeEach(() => loyalty.forgetProgramState());

  it("sends the unsynced orders oldest first, past a rule refusal, and marks those loyalty answered", async () => {
    const { calls, deps } = loyaltyApp({
      11: jsonResponse(422, { message: "Sudah dapat stamp hari ini.", reason: "daily_limit" }),
      12: jsonResponse(422, { message: "The order type field is required.", errors: {} }),
    });
    const { orders, synced, asked } = fakeOrders(rows, [10, 11, 12, 13]);

    const result = await quietly(() => syncPendingStamps({ ...deps, orders }));

    assert.deepEqual(asked, [{ days: 2, limit: 100 }]);
    assert.deepEqual(stampedIds(calls), [10, 11, 12, 13]);
    // Without its cashier (not kept with the order).
    assert.equal(calls.find((call) => call.url.endsWith("/stamps")).body.cashier_id, null);
    assert.deepEqual(synced, [10, 11, 13]);
    assert.deepEqual(result, { sent: 2, refused: 1, failed: 1, stopped: false, pending: 4 });
  });

  it("stops at the first order loyalty can't be reached for", async () => {
    const { calls, deps } = loyaltyApp({ 11: jsonResponse(500, {}) });
    const { orders, synced } = fakeOrders(rows, [10, 11, 12]);

    const result = await syncPendingStamps({ ...deps, orders });

    assert.deepEqual(stampedIds(calls), [10, 11]);
    assert.deepEqual(synced, [10]);
    assert.deepEqual(result, { sent: 1, refused: 0, failed: 0, stopped: true, pending: 3 });
  });

  it("does nothing while the stamp card is off, or with LOYALTY_SYNC_DAYS 0", async () => {
    const off = loyaltyApp({ active: false });
    const offOrders = fakeOrders(rows, [10]);
    assert.equal(await syncPendingStamps({ ...off.deps, orders: offOrders.orders }), null);
    assert.deepEqual(offOrders.asked, []);
    assert.deepEqual(stampedIds(off.calls), []);

    const never = loyaltyApp({});
    const neverOrders = fakeOrders(rows, [10]);
    assert.equal(await syncPendingStamps({ ...never.deps, orders: neverOrders.orders, days: 0 }), null);
    assert.equal(never.calls.length, 0);
  });

  describe("without a loyalty key", () => {
    const config = require("../../src/config/env");
    afterEach(() =>
      client.setConnectionResolver(async () => ({ apiUrl: config.loyalty.apiUrl, apiToken: config.loyalty.apiToken }))
    );

    it("does nothing", async () => {
      client.setConnectionResolver(async () => ({ apiUrl: "", apiToken: "" }));
      const { calls, deps } = loyaltyApp({});
      const { orders, asked } = fakeOrders(rows, [10]);

      assert.equal(await syncPendingStamps({ ...deps, orders }), null);
      assert.equal(calls.length, 0);
      assert.deepEqual(asked, []);
    });
  });
});

describe("Program Promo endpoints (/api/loyalty)", () => {
  const controller = require("../../src/modules/loyalty/loyalty.controller");
  const PROGRAM = { code: "stamp_card", active: true, rules: { stamps_per_card: 12 }, rewards: [], can_manage: true };
  const originalFetch = globalThis.fetch;
  let calls;

  // The loyalty app behind the controller answers `reply` (the whole program by default).
  let actors;
  const loyaltyAnswers = (reply = () => jsonResponse(200, PROGRAM)) => {
    calls = [];
    actors = [];
    globalThis.fetch = async (url, init) => {
      calls.push([init.method, url.replace("http://loyalty.test/api/pos", ""), init.body ? JSON.parse(init.body) : undefined]);
      actors.push(init.headers["X-POS-User"]);
      return reply();
    };
  };
  // Runs a handler: { status, body } answered, or { error } passed to next.
  const call = (handler, { body = {}, params = {}, query = {}, user = { _id: 1, id: 1, name: "Admin" } } = {}) =>
    new Promise((resolve) => {
      const res = {
        set: () => res,
        status: (status) => {
          res.statusCode = status;
          return res;
        },
        json: (payload) => resolve({ status: res.statusCode, body: payload }),
      };
      handler({ body, params, query, user }, res, (error) => resolve({ error }));
    });

  beforeEach(() => loyalty.forgetProgramState());
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends the rules changed, as whole numbers, and answers the whole program", async () => {
    loyaltyAnswers();

    const answer = await call(controller.updateProgram, {
      body: { stamps_per_card: "12", min_order_total: 30000, max_stamps_per_day: 0, other: 1 },
    });

    assert.deepEqual(answer, { status: 200, body: { success: true, data: PROGRAM } });
    assert.deepEqual(calls, [["PUT", "/program", { stamps_per_card: 12, min_order_total: 30000, max_stamps_per_day: 0 }]]);
    assert.deepEqual(actors, ["Admin"]);
  });

  it("names the POS user for the loyalty dashboard's log, URL-encoded", async () => {
    loyaltyAnswers();

    await call(controller.updateProgram, { body: { active: false }, user: { _id: 2, id: 2, name: " Sita Ayu · Kasir " } });

    assert.deepEqual(actors, [encodeURIComponent("Sita Ayu · Kasir")]);
  });

  it("refuses a rule that is not a whole number, or nothing to change, without asking loyalty", async () => {
    loyaltyAnswers();

    for (const body of [{ stamps_per_card: "abc" }, { card_valid_months: 1.5 }, { min_order_total: -1 }, { active: "yes" }, {}]) {
      const { error } = await call(controller.updateProgram, { body });
      assert.equal(error.status, 400, JSON.stringify(body));
    }
    assert.deepEqual(calls, []);
  });

  it("passes loyalty's field errors and its HQ-only refusal on to the form", async () => {
    const errors = { stamps_per_card: ["Stamp per kartu tidak boleh kurang dari posisi hadiah (10)."] };
    loyaltyAnswers(() => jsonResponse(422, { message: errors.stamps_per_card[0], errors }));
    const invalid = await call(controller.updateProgram, { body: { stamps_per_card: 8 } });
    assert.equal(invalid.error.status, 422);
    assert.equal(invalid.error.message, errors.stamps_per_card[0]);
    assert.deepEqual(invalid.error.details.errors, errors);

    loyaltyAnswers(() =>
      jsonResponse(403, { message: "Hanya outlet pusat yang bisa mengubah aturan Stamp Card.", reason: "not_hq" })
    );
    const notHq = await call(controller.addReward, { body: { stamps: 3, label: "Roti" } });
    assert.equal(notHq.error.status, 403);
    assert.equal(notHq.error.message, "Hanya outlet pusat yang bisa mengubah aturan Stamp Card.");
    assert.equal(notHq.error.details.reason, "not_hq");
  });

  it("adds, changes and deletes a reward: its position, names and picture", async () => {
    loyaltyAnswers();

    await call(controller.addReward, { body: { stamps: "3", label: " Roti Kukus gratis ", short: " Roti ", kind: "bun" } });
    await call(controller.updateReward, { params: { id: "4" }, body: { stamps: 6, label: " Es Kopi ", short: "", kind: "drink" } });
    await call(controller.deleteReward, { params: { id: "4" } });

    assert.deepEqual(calls, [
      ["POST", "/rewards", { stamps: 3, label: "Roti Kukus gratis", short: "Roti", kind: "bun" }],
      ["PUT", "/rewards/4", { label: "Es Kopi", short: null, kind: "drink", stamps: 6 }],
      ["DELETE", "/rewards/4", undefined],
    ]);
    // Who made each change, for the loyalty dashboard's Log aktivitas.
    assert.deepEqual(actors, ["Admin", "Admin", "Admin"]);

    const { error } = await call(controller.updateReward, { params: { id: "4" }, body: { stamps: 0 } });
    assert.equal(error.status, 400);
    assert.equal(calls.length, 3);
  });

  it("redeems by reward id with the cashier's name, or by stamp", async () => {
    loyaltyAnswers(() => jsonResponse(201, { redeemed: { reward_id: 3 } }));
    const user = { _id: 5, id: 5, name: "fuad" };

    assert.equal((await call(controller.redeemReward, { body: { phone: "0812", rewardId: 3 }, user })).status, 201);
    await call(controller.redeemReward, { body: { phone: "0812", rewardStamps: 5 }, user });
    const { error } = await call(controller.redeemReward, { body: { phone: "0812", rewardId: "x" }, user });

    assert.equal(error.status, 400);
    assert.deepEqual(
      calls.map(([, , body]) => body),
      [
        { phone: "0812", reward_id: 3, cashier_id: 5, cashier_name: "fuad" },
        { phone: "0812", reward_stamps: 5, cashier_id: 5, cashier_name: "fuad" },
      ]
    );
  });

  it("passes an outlet filter on for the stamps and rewards handed over", async () => {
    loyaltyAnswers(() => jsonResponse(200, { data: [], meta: {} }));

    await call(controller.listStamps, { query: { outlet: "VOKASI" } });
    await call(controller.listRedemptions, { query: { page: "2" } });

    assert.deepEqual(
      calls.map(([method, path]) => `${method} ${path}`),
      ["GET /stamps?page=1&per_page=20&outlet=VOKASI", "GET /redemptions?page=2&per_page=20"]
    );
  });
});
