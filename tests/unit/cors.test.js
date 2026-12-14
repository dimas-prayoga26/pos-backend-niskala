const test = require("node:test");
const assert = require("node:assert/strict");
const { isAllowedOrigin } = require("../../src/config/cors");

const origins = ["https://pos.coffeeniskala.com"];
const allowed = (origin, nodeEnv) => isAllowedOrigin(origin, { nodeEnv, origins });

test("production lets only the POS address call the API with its cookie", () => {
  assert.equal(allowed("https://pos.coffeeniskala.com", "production"), true);
  // A page on the cafe Wi-Fi or on the cashier's own device is refused.
  assert.equal(allowed("http://192.168.1.50:5173", "production"), false);
  assert.equal(allowed("http://10.0.0.7:5175", "production"), false);
  assert.equal(allowed("http://localhost:5173", "production"), false);
  assert.equal(allowed("https://evil.example", "production"), false);
  // Same-origin and server-to-server requests carry no Origin.
  assert.equal(allowed(undefined, "production"), true);
});

test("development also lets local and Wi-Fi Vite servers in", () => {
  assert.equal(allowed("http://localhost:5173", "development"), true);
  assert.equal(allowed("http://192.168.1.50:5173", "development"), true);
  assert.equal(allowed("http://192.168.1.50:8080", "development"), false);
  assert.equal(allowed("https://evil.example", "development"), false);
});
