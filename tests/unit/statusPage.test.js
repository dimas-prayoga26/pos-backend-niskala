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
    assert.match(page, /<main data-state="connected">/);
    assert.match(page, /<div class="plug" data-plug="connected">\s*<svg[^>]*Steker tersambung ke stopkontak/);
    assert.match(page, /<div class="plug" data-plug="disconnected" hidden>/);
    assert.match(page, /<span id="status-title">Terhubung<\/span>/);
    assert.match(page, /id="status-detail">Server dan database berjalan normal\.</);
    assert.match(page, /Dicek 10\.04\.05 WIB|Dicek 10:04:05 WIB/);
  });

  it("shows the plug pulled out when it does not", () => {
    const page = renderStatusPage({ connected: false, checkedAt: CHECKED_AT });

    assert.match(page, /<title>API POS · Terputus<\/title>/);
    assert.match(page, /<main data-state="disconnected">/);
    assert.match(page, /<div class="plug" data-plug="connected" hidden>/);
    assert.match(page, /<div class="plug" data-plug="disconnected">\s*<svg[^>]*Steker tercabut dari stopkontak/);
    assert.match(page, /<span id="status-title">Terputus<\/span>/);
    assert.match(page, /id="status-detail">Server berjalan, tetapi database tidak bisa dihubungi\.</);
  });

  it("checks again from the open page, so a server that stops answering pulls the plug out", () => {
    const page = renderStatusPage({ connected: true, checkedAt: CHECKED_AT });
    const script = /<script>([\s\S]*)<\/script>/.exec(page)[1];

    // No reload that would leave the last page standing when it fails.
    assert.doesNotMatch(page.replace(/<noscript>[\s\S]*?<\/noscript>/, ""), /http-equiv="refresh"/);
    assert.match(script, /fetch\(location\.pathname/);
    assert.match(script, /controller\.abort\(\), 15000/);
    assert.match(script, /setTimeout\(check, 30000\)/);
    assert.match(script, /"unreachable":\{"title":"Terputus","detail":"Server tidak merespons\."/);
    // Only the server's own page counts as an answer.
    assert.match(script, /<main data-state="\(connected\|disconnected\)"/);
    assert.doesNotThrow(() => new Function(script));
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
