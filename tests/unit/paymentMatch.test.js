const test = require("node:test");
const assert = require("node:assert/strict");
const { parseCsv, parseLink } = require("../../src/infrastructure/googleSheets/googleSheet");
const { hideNames } = require("../../src/modules/paymentSources/paymentSource.items");
const { numbersIn } = require("../../src/modules/paymentSources/paymentSource.match");

test("a Google Sheet link gives its id and tab; any other address is refused", () => {
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789ab";
  assert.deepEqual(parseLink(` https://docs.google.com/spreadsheets/d/${id}/edit?gid=600684913#gid=600684913 `), { id, gid: "600684913" });
  assert.deepEqual(parseLink(`https://docs.google.com/spreadsheets/d/${id}`), { id, gid: "0" });
  for (const link of [
    "",
    null,
    `http://docs.google.com/spreadsheets/d/${id}`,
    `https://docs.google.com.evil.test/spreadsheets/d/${id}`,
    `https://evil.test/?u=https://docs.google.com/spreadsheets/d/${id}`,
    "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz01234",
  ]) {
    assert.equal(parseLink(link), null, String(link));
  }
});

test("CSV cells keep commas, quotes and line breaks inside quotes", () => {
  assert.deepEqual(parseCsv('a," Rp 1,297,851 ","kata ""kutip"""\r\n,"dua\nbaris",\r\n'), [
    ["a", "Rp 1,297,851", 'kata "kutip"'],
    ["", "dua baris", ""],
    [""],
  ]);
});

test("a figure is recognised however the sheet writes it", () => {
  const numbers = numbersIn(["Rp 1,297,851", "2.300.000", "6692459.5", "-Rp 2,206,486", "Rp -", "Bahan"]);
  for (const value of [1297851, 2300000, 6692460, -2206486]) assert.ok(numbers.has(value), String(value));
  assert.ok(!numbers.has(1297850));
  assert.ok(!numbers.has(2206486), "a minus counts");
  assert.deepEqual([...numbersIn(["-Rp10,137"])], [-10137]);
  assert.deepEqual([...numbersIn(["25-30"])], [25, 30]);
});

test("whose wages they are stays out of what is sent", () => {
  assert.equal(hideNames("Gaji Budi Santoso"), "Gaji");
  assert.equal(hideNames("Pengganti gaji Ani"), "Pengganti gaji");
  assert.equal(hideNames("Token Listrik"), "Token Listrik");
  assert.equal(hideNames(null), "");
});
