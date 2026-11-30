const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { renderStatusPage } = require("../../src/modules/status/status.page");
const { createDatabaseCheck } = require("../../src/modules/status/status.service");

// 03:04:05 UTC = 10:04:05 in Jakarta.
const CHECKED_AT = new Date("2026-11-30T03:04:05Z");

describe("API status page", () => {
  it("shows the plug in its socket while the database answers", () => {
    const page = renderStatusPage({ connected: true, checkedAt: CHECKED_AT });

    assert.match(page, /<title>API POS · Terhubung<\/title>/);
    assert.match(page, /Steker tersambung ke stopkontak/);
    assert.match(page, /Server dan database berjalan normal\./);
    assert.match(page, /Dicek 10\.04\.05 WIB|Dicek 10:04:05 WIB/);
    assert.doesNotMatch(page, /Terputus/);
  });

  it("shows the plug pulled out when it does not", () => {
    const page = renderStatusPage({ connected: false, checkedAt: CHECKED_AT });

    assert.match(page, /<title>API POS · Terputus<\/title>/);
    assert.match(page, /Steker tercabut dari stopkontak/);
    assert.match(page, /database tidak bisa dihubungi/);
    assert.doesNotMatch(page, /Terhubung/);
  });
});

describe("database check", () => {
  it("is connected when SELECT 1 answers, and keeps the answer a few seconds", async () => {
    let clock = 0;
    let calls = 0;
    const check = createDatabaseCheck({
      query: async () => {
        calls += 1;
      },
      cacheMs: 5000,
      now: () => clock,
    });

    assert.equal((await check()).connected, true);
    clock = 4000;
    await check();
    assert.equal(calls, 1);
    clock = 5001;
    await check();
    assert.equal(calls, 2);
  });

  it("is disconnected when the query fails or takes too long, one check for many visitors", async () => {
    const failing = createDatabaseCheck({ query: async () => Promise.reject(new Error("ECONNREFUSED")) });
    assert.equal((await failing()).connected, false);

    let calls = 0;
    const hanging = createDatabaseCheck({
      query: () => {
        calls += 1;
        return new Promise(() => {});
      },
      timeoutMs: 20,
    });
    const results = await Promise.all([hanging(), hanging(), hanging()]);
    assert.deepEqual(
      results.map((result) => result.connected),
      [false, false, false]
    );
    assert.equal(calls, 1);
  });
});
