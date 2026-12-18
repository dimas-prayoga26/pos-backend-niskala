const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "unit-test-secret";
const jwt = require("jsonwebtoken");
const config = require("../../src/config/env");
const userService = require("../../src/modules/users/user.service");
const authenticate = require("../../src/shared/middleware/authenticate");

const DAY_S = 24 * 60 * 60;

// Runs the middleware with a cookie and returns what it passed to next().
const run = async (accessToken, findById) => {
  const original = userService.findById;
  userService.findById = findById;
  try {
    const req = { cookies: accessToken ? { accessToken } : {} };
    let passed;
    await authenticate(req, {}, (error) => {
      passed = error;
    });
    return { error: passed, user: req.user };
  } finally {
    userService.findById = original;
  }
};

const cashier = async (id) => ({ _id: id, id, name: "Kasir", role: "Cashier" });

test("a login lasts 30 days, as long as its cookie", () => {
  const { exp, iat } = jwt.decode(userService.signAccessToken(7));
  assert.equal(exp - iat, 30 * DAY_S);
  assert.equal(userService.SESSION_MAX_AGE_MS, 30 * DAY_S * 1000);
});

test("a login from yesterday still opens the POS", async () => {
  const yesterday = Math.floor(Date.now() / 1000) - 26 * 60 * 60;
  const token = jwt.sign({ _id: 7, iat: yesterday }, config.accessTokenSecret, { expiresIn: "30d" });
  const { error, user } = await run(token, cashier);
  assert.equal(error, undefined);
  assert.equal(user._id, 7);
});

test("only a missing, bad or expired token sends the POS to the login page (401)", async () => {
  const expired = jwt.sign({ _id: 7 }, config.accessTokenSecret, { expiresIn: -10 });
  const forged = jwt.sign({ _id: 7 }, "another-secret");
  for (const token of [undefined, expired, forged, "not-a-token"]) {
    const { error } = await run(token, cashier);
    assert.equal(error?.statusCode, 401, `token ${token}`);
  }
  const { error } = await run(userService.signAccessToken(99), async () => null);
  assert.equal(error.statusCode, 401);
});

test("a database error while checking the login is a server error, not a logout", async () => {
  const outage = Object.assign(new Error("getaddrinfo ENOTFOUND localhost"), { code: "ENOTFOUND" });
  const { error, user } = await run(userService.signAccessToken(7), async () => {
    throw outage;
  });
  assert.equal(error, outage);
  assert.notEqual(error.statusCode, 401);
  assert.equal(user, undefined);
});
