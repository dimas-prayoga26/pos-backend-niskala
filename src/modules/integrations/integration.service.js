// Pengaturan → API (API Management): the outside services the POS calls and
// their keys.
// - loyalty (Stamp Card): without a key, or switched off, the POS has no
//   loyalty at all (no stamp card, no Hadiah Stamp Card, no stamp or Tukar at
//   the cashier).
// - claude: Cocokkan dengan AI in Dashboard → Gap Rekening. Its base_url is
//   the link of the Google Sheet to compare with; Claude's own URL is fixed.
const createHttpError = require("http-errors");
const claude = require("../../infrastructure/claude/claudeClient");
const googleSheet = require("../../infrastructure/googleSheets/googleSheet");
const config = require("../../config/env");
const logger = require("../../shared/logger");
const { open, seal } = require("../../shared/utils/secretBox");
const repository = require("./integration.repository");

const LOYALTY = "loyalty";
const CLAUDE = "claude";
// In the order the page shows them.
const NAMES = { [LOYALTY]: "Loyalty (Stamp Card)", [CLAUDE]: "Claude (Gap Rekening)" };
const CLAUDE_URL_LABEL = "Link Google Sheet";
const CACHE_MS = 30 * 1000;
const MAX_URL_LENGTH = 255;
const MAX_KEY_LENGTH = 500;

let loyaltyCache = null;

const forgetCache = () => {
  loyaltyCache = null;
};

// { apiUrl, apiToken } the loyalty client calls with; {} when off or
// without a key. No row yet: .env (moved into the row at boot when set).
const loyaltyConnection = async () => {
  if (loyaltyCache && Date.now() - loyaltyCache.at < CACHE_MS) return loyaltyCache.value;

  const row = await repository.findByCode(LOYALTY);
  let value = {};
  if (!row) {
    value = { apiUrl: config.loyalty.apiUrl, apiToken: config.loyalty.apiToken };
  } else if (row.is_active && row.base_url && row.api_key_sealed) {
    const apiToken = open(row.api_key_sealed);
    if (apiToken) {
      value = { apiUrl: row.base_url, apiToken };
    } else {
      logger.warn("Loyalty API key can't be read (JWT_SECRET changed?): enter it again in Pengaturan → API");
    }
  }

  loyaltyCache = { value, at: Date.now() };
  return value;
};

const isLoyaltyEnabled = async () => {
  const { apiUrl, apiToken } = await loyaltyConnection();
  return Boolean(apiUrl && apiToken);
};

// { apiKey, sheetLink }, or null when off or not filled in.
const claudeConnection = async () => {
  const row = await repository.findByCode(CLAUDE);
  if (!row?.is_active || !row.base_url || !row.api_key_sealed) return null;
  const apiKey = open(row.api_key_sealed);
  return apiKey ? { apiKey, sheetLink: row.base_url } : null;
};

// What the page shows: never the key itself, only its last 4 characters.
const toView = (code, row) => ({
  code,
  name: NAMES[code],
  baseUrl: row?.base_url || "",
  hasKey: Boolean(row?.api_key_sealed),
  keyHint: row?.api_key_sealed ? row.api_key_hint || "" : "",
  // A key sealed with another JWT_SECRET: it is there but unusable.
  keyUnreadable: Boolean(row?.api_key_sealed) && open(row.api_key_sealed) === null,
  isActive: row ? Boolean(row.is_active) : false,
  updatedAt: row?.updated_at || null,
});

const list = () =>
  Promise.all(Object.keys(NAMES).map(async (code) => toView(code, await repository.findByCode(code))));

const assertCode = (code) => {
  if (!Object.hasOwn(NAMES, code)) throw createHttpError(404, "Integrasi tidak ditemukan.");
};

// https://... without trailing slashes; for claude the link of a Google Sheet.
const normalizeUrl = (code, value) => {
  const url = String(value ?? "").trim().replace(/\/+$/, "");
  if (!url) return "";
  if (code === CLAUDE) {
    if (url.length > MAX_URL_LENGTH || !googleSheet.parseLink(url)) {
      throw createHttpError(400, `${CLAUDE_URL_LABEL} harus diawali https://docs.google.com/spreadsheets/.`);
    }
    return url;
  }
  if (url.length > MAX_URL_LENGTH || !/^https?:\/\/[^\s/]+/i.test(url)) {
    throw createHttpError(400, "URL API harus diawali http:// atau https://.");
  }
  return url;
};

// apiKey: a new key; null removes it; undefined keeps the saved one.
const normalizeKey = (value) => {
  if (value === undefined || value === null) return value;
  const key = String(value).trim();
  if (!key) return undefined;
  if (key.length > MAX_KEY_LENGTH) throw createHttpError(400, "API key terlalu panjang.");
  return key;
};

const update = async (code, { baseUrl, apiKey, isActive }, userId) => {
  assertCode(code);
  const url = normalizeUrl(code, baseUrl);
  const key = normalizeKey(apiKey);
  const active = isActive !== false;
  const saved = await repository.findByCode(code);
  if (active && key !== null && !url) {
    throw createHttpError(400, `${code === CLAUDE ? CLAUDE_URL_LABEL : "URL API"} wajib diisi.`);
  }
  if (active && key === undefined && !saved?.api_key_sealed) throw createHttpError(400, "API key wajib diisi.");

  await repository.upsert(code, {
    baseUrl: url,
    apiKeySealed: key === undefined ? undefined : key === null ? null : seal(key),
    apiKeyHint: key ? key.slice(-4) : null,
    isActive: active,
    updatedBy: userId,
  });
  forgetCache();
  return toView(code, await repository.findByCode(code));
};

// Tes koneksi: the values typed (a key left empty: the saved one) against
// the loyalty app's GET /program. { ok, message }. Each outlet has its own
// key, so the outlet loyalty knows it by is said too. claude: whether the key
// works (free of charge) and the sheet can be read.
const test = async (code, { baseUrl, apiKey } = {}, { request, checkKey, readTab } = {}) => {
  assertCode(code);
  const saved = await repository.findByCode(code);
  const apiUrl = normalizeUrl(code, baseUrl ?? saved?.base_url);
  const apiToken = normalizeKey(apiKey) || (saved?.api_key_sealed ? open(saved.api_key_sealed) : "");
  if (!apiUrl || !apiToken) {
    return { ok: false, message: `Isi ${code === CLAUDE ? CLAUDE_URL_LABEL : "URL API"} dan API key dulu.` };
  }

  if (code === CLAUDE) {
    try {
      const { id, gid } = googleSheet.parseLink(apiUrl);
      await (checkKey || claude.checkKey)(apiToken);
      await (readTab || googleSheet.readTab)(id, gid);
      return { ok: true, message: "Tersambung: Claude dan Google Sheet." };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  const client = require("../loyalty/loyalty.client");
  try {
    const { data } = await (request || client.request)("GET", "/program", undefined, {
      connection: { apiUrl, apiToken },
    });
    const outlet = data?.outlet?.name ? ` · ${data.outlet.name}` : "";
    return { ok: true, message: `Tersambung: ${data?.name || "Loyalty"}${outlet}.` };
  } catch (error) {
    return { ok: false, message: `Tidak tersambung: ${error.message}` };
  }
};

module.exports = { claudeConnection, forgetCache, isLoyaltyEnabled, list, loyaltyConnection, test, update };
