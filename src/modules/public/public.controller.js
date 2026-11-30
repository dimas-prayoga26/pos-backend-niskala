const crypto = require("node:crypto");
const createHttpError = require("http-errors");
const config = require("../../config/env");
const asyncHandler = require("../../shared/http/asyncHandler");
const menuSectionsService = require("./menuSections.service");

const MAX_LIMIT = 20;

const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();

// PUBLIC_API_KEY set: only callers with that X-API-Key get through.
const requirePublicApiKey = (req, res, next) => {
  const expected = config.publicApi.key;
  if (!expected) return next();

  const given = req.get("x-api-key") || "";
  if (given && crypto.timingSafeEqual(digest(given), digest(expected))) return next();

  return next(createHttpError(401, "API key tidak valid."));
};

// Where image URLs point: PUBLIC_BASE_URL, else the address the request
// came in on (https behind the hosting's proxy).
const baseUrlOf = (req) => {
  if (config.publicApi.baseUrl) return config.publicApi.baseUrl;
  const forwardedProto = String(req.get("x-forwarded-proto") || "").split(",")[0].trim();
  return `${forwardedProto || req.protocol}://${req.get("host")}`;
};

// A whole number from 1 to max, the fallback when absent, NaN when invalid.
const queryNumber = (value, fallback, max) => {
  if (value === undefined || value === "") return fallback;
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= max ? number : NaN;
};

// ?limit=5 of the menu endpoint: menus in the section (1-20, default 5).
// Invalid: a 400.
const menuSectionOptions = (req) => {
  const limit = queryNumber(req.query.limit, 5, MAX_LIMIT);

  if (Number.isNaN(limit)) throw createHttpError(400, `limit harus angka 1-${MAX_LIMIT}.`);
  return { limit, baseUrl: baseUrlOf(req) };
};

// GET /api/public/menus/:section[?limit=5] (coffee, non-coffee, main-course,
// snack-bakery, ready-to-drink): one section, ranked on every sale since the
// POS went live.
const getMenuSection = asyncHandler(async (req, res, next) => {
  const options = menuSectionOptions(req);
  const slug = String(req.params.section || "").toLowerCase();
  const section = await menuSectionsService.findMenuSection(slug, options);

  if (!section) {
    const slugs = menuSectionsService.SECTIONS.map((item) => item.slug).join(", ");
    return next(createHttpError(404, `Kategori tidak ditemukan. Pilihan: ${slugs}.`));
  }

  res.set("Cache-Control", "public, max-age=300");
  return res.status(200).json({ success: true, data: section });
});

module.exports = { getMenuSection, requirePublicApiKey };
