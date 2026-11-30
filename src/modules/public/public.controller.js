const crypto = require("node:crypto");
const createHttpError = require("http-errors");
const config = require("../../config/env");
const asyncHandler = require("../../shared/http/asyncHandler");
const menuSectionsService = require("./menuSections.service");

const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();

// PUBLIC_API_KEY set: only callers with that X-API-Key get through.
const requirePublicApiKey = (req, res, next) => {
  const expected = config.publicApi.key;
  if (!expected) return next();

  const given = req.get("x-api-key") || "";
  if (given && crypto.timingSafeEqual(digest(given), digest(expected))) return next();

  return next(createHttpError(401, "API key tidak valid."));
};

// GET /api/public/menus/:section (coffee, non-coffee, main-course,
// snack-bakery, ready-to-drink): the section's top 5, ranked on every sale
// since the POS went live. No query parameters.
const getMenuSection = asyncHandler(async (req, res, next) => {
  const slug = String(req.params.section || "").toLowerCase();
  const section = await menuSectionsService.findMenuSection(slug);

  if (!section) {
    const slugs = menuSectionsService.SECTIONS.map((item) => item.slug).join(", ");
    return next(createHttpError(404, `Kategori tidak ditemukan. Pilihan: ${slugs}.`));
  }

  res.set("Cache-Control", "public, max-age=300");
  return res.status(200).json({ success: true, data: section });
});

module.exports = { getMenuSection, requirePublicApiKey };
