process.env.PUBLIC_API_KEY = "unit-key";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { finalPriceOf } = require("../../src/modules/public/menuSections.service");
const { requirePublicApiKey } = require("../../src/modules/public/public.controller");

describe("public API", () => {
  it("charges a discounted menu like the cashier's menu card", () => {
    assert.equal(finalPriceOf(20000, 10), 18000);
    assert.equal(finalPriceOf(19999, 10), 17999);
    assert.equal(finalPriceOf(15000, 0), 15000);
    assert.equal(finalPriceOf(null, 10), null);
  });

  it("asks for X-API-Key when PUBLIC_API_KEY is set", () => {
    const run = (key) => {
      let passed;
      requirePublicApiKey({ get: (name) => (name === "x-api-key" ? key : undefined) }, {}, (error) => {
        passed = error;
      });
      return passed;
    };

    assert.equal(run("unit-key"), undefined);
    assert.equal(run("wrong").status, 401);
    assert.equal(run(undefined).status, 401);
  });
});
