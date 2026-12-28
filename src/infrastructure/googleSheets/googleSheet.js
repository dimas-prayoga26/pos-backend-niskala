// Reads a Google Sheet that anyone with the link may view, as CSV. It only
// ever reads: a sheet can't be changed this way.
const createHttpError = require("http-errors");
const config = require("../../config/env");

const TIMEOUT_MS = 20 * 1000;
const MAX_LENGTH = 2 * 1024 * 1024;
const LINK = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([\w-]{20,100})(?=[/?#]|$)/;
const MONTH_NAMES = [
  "JANUARI", "FEBRUARI", "MARET", "APRIL", "MEI", "JUNI",
  "JULI", "AGUSTUS", "SEPTEMBER", "OKTOBER", "NOVEMBER", "DESEMBER",
];

// { id, gid } of a sheet's link (gid: the tab it opens), or null.
const parseLink = (link) => {
  const text = String(link || "").trim();
  const id = text.match(LINK)?.[1];
  return id ? { id, gid: text.match(/[?#&]gid=(\d+)/)?.[1] || "0" } : null;
};

// The link that opens a tab with a cell or range (A1 notation) selected.
const linkTo = (id, gid, range = "") =>
  `https://docs.google.com/spreadsheets/d/${id}/edit?gid=${gid}#gid=${gid}${range ? `&range=${range}` : ""}`;

// "G23" for line 23 (as the sheet counts) and column 6 (from 0).
const cellName = (line, column) => {
  let letters = "";
  for (let left = column + 1; left > 0; left = Math.floor((left - 1) / 26)) {
    letters = String.fromCharCode(65 + ((left - 1) % 26)) + letters;
  }
  return `${letters}${line}`;
};

// The amount a cell holds, in whole rupiah: "Rp 1,297,851 ", "2.300.000",
// "6692459.5", "-Rp10,137", "Rp -" (0). null when it holds none.
const parseAmount = (cell) => {
  const text = String(cell || "").trim();
  if (/^(rp\.?)?\s*-$/i.test(text)) return 0;
  const [, minus, digits] = text.match(/^(-?)\s*(?:rp\.?)?\s*(-?\d[\d.,]*)$/i) || [];
  if (!digits) return null;
  const isNegative = Boolean(minus) || digits.startsWith("-");
  const plain = digits.replace("-", "");
  const decimals = plain.match(/^(.*)[.,](\d{1,2})$/);
  const whole = Number((decimals ? decimals[1] : plain).replace(/\D/g, "") || 0);
  const value = Math.round(whole + (decimals ? Number(`0.${decimals[2]}`) : 0));
  return isNegative ? -value : value;
};

// Rows of cells; quotes, commas and line breaks inside quotes as in RFC 4180.
const parseCsv = (text) => {
  const rows = [[""]];
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const row = rows.at(-1);
    if (quoted) {
      if (char !== '"') row[row.length - 1] += char;
      else if (text[index + 1] === '"') row[row.length - 1] += text[(index += 1)];
      else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ",") row.push("");
    else if (char === "\n") rows.push([""]);
    else if (char !== "\r") row[row.length - 1] += char;
  }
  return rows.map((row) => row.map((cell) => cell.replace(/\s+/g, " ").trim()));
};

const download = async (path, type) => {
  let response;
  let text;
  try {
    response = await fetch(`${config.googleSheetsUrl}/spreadsheets/d/${path}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await response.text();
  } catch {
    throw createHttpError(502, "Google Sheet tidak bisa dihubungi. Coba lagi.");
  }
  // A sheet that isn't shared answers with Google's sign-in page.
  if (!response.ok || !String(response.headers.get("content-type")).startsWith(type)) {
    throw createHttpError(502, "Google Sheet tidak bisa dibaca. Ubah aksesnya ke \"Siapa saja yang memiliki link\".");
  }
  if (text.length > MAX_LENGTH) throw createHttpError(502, "Google Sheet terlalu besar.");
  return text;
};

const readTab = async (id, gid) => parseCsv(await download(`${id}/export?format=csv&gid=${gid}`, "text/csv"));

// "OKTOBER" for 2026-10, as the sheet writes it.
const monthName = (month) => MONTH_NAMES[Number(month.split("-")[1]) - 1];

// Per month (YYYY-MM) its tab, named as in "OKTOBER" or "OKTOBER 2026":
// { gid, rows }, or null when there is none.
const readMonthTabs = async (id, months) => {
  const page = await download(`${id}/htmlview`, "text/html");
  const tabs = [...page.matchAll(/name:\s*"([^"]*)",\s*pageUrl:\s*"[^"]*",\s*gid:\s*"(\d+)"/g)];
  return Promise.all(
    months.map(async (month) => {
      const name = monthName(month);
      const tab = [`${name} ${month.split("-")[0]}`, name]
        .map((wanted) => tabs.find(([, title]) => title.trim().toUpperCase() === wanted))
        .find(Boolean);
      return tab ? { gid: tab[2], rows: await readTab(id, tab[2]) } : null;
    })
  );
};
const readMonthTab = async (id, month) => {
  const [tab] = await readMonthTabs(id, [month]);
  if (!tab) throw createHttpError(502, `Tab ${monthName(month)} tidak ada di Google Sheet.`);
  return tab;
};

module.exports = { cellName, linkTo, monthName, parseAmount, parseCsv, parseLink, readMonthTab, readMonthTabs, readTab };
