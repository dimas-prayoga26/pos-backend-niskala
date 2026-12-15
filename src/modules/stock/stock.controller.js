const createHttpError = require("http-errors");
const { emitRealtimeEvent } = require("../../infrastructure/realtime/socket");
const { pool } = require("../../infrastructure/database/pool");
const asyncHandler = require("../../shared/http/asyncHandler");
const { isDuplicateEntryError } = require("../../shared/utils/dbErrors");
const { toTitleName } = require("../../shared/utils/names");
const StockItem = require("./stock.repository");
const { isSupplyItemName } = require("./supply.repository");
const { merkIdOf } = require("../shopping/shopping.nota");
const { merkOf } = require("../shopping/shopping.validation");

const toNonNegativeNumber = (value) => Math.max(Number(value) || 0, 0);

// A hidden bahan (is_active = 0) keeps its name, so the list may not show it.
const rethrowDuplicateName = (name) => async (error) => {
  if (!isDuplicateEntryError(error)) throw error;
  if (await StockItem.isHiddenName(name)) {
    throw createHttpError(409, `${name} sudah dipakai bahan yang disembunyikan. Pilih nama lain.`);
  }
  throw createHttpError(409, `Bahan ${name} sudah ada di Stok → Bahan Baku.`);
};

const normalizeStockPayload = (body) => ({
  name: toTitleName(body.name),
  category: String(body.category || "").trim(),
  unit: String(body.unit || "").trim(),
  stock: toNonNegativeNumber(body.stock),
  minimumStock: toNonNegativeNumber(body.minimumStock),
  supplier: String(body.supplier || "").trim(),
  isUnlimited: Boolean(body.isUnlimited),
  // Tambah Bahan and Edit Bahan; the table's switch uses PATCH /:id/recipe-use.
  isRecipeIngredient: body.isRecipeIngredient === undefined ? true : Boolean(body.isRecipeIngredient),
});

const validateStockPayload = async ({ name, category, unit }) => {
  if (!name || !category || !unit) {
    return createHttpError(400, "Name, category, and unit are required!");
  }

  if (await StockItem.isSemiItemName(name)) {
    return createHttpError(409, `${name} sudah dipakai di bahan olahan. Pilih nama lain.`);
  }

  if (await isSupplyItemName(name)) {
    return createHttpError(409, `${name} sudah tercatat sebagai barang Lainnya. Pilih nama lain.`);
  }

  return null;
};

// Merk of Tambah / Edit Bahan: { merkId }, a new { merkName } (created here,
// like in Tambah Belanja) or neither / null for none. Undefined when the body
// has no merk at all, so Edit Bahan keeps it.
const merkIdFrom = async (body) => {
  if (!("merkId" in body) && !("merkName" in body)) return undefined;
  return merkIdOf(pool, merkOf(body));
};

const emitStockChanged = (action, stockItemId) =>
  emitRealtimeEvent("stock:changed", { action, stockItemId });

const getStockItems = asyncHandler(async (_req, res) => {
  const stockItems = await StockItem.findAll();

  res.status(200).json({ success: true, data: stockItems });
});

// Info (ⓘ) on Bahan Baku: per bahan, the menus whose recipe uses it and the
// bahan olahan made from it, by name.
const getStockItemUsage = asyncHandler(async (_req, res) => {
  res.status(200).json({ success: true, data: await StockItem.findUsage() });
});

// Terakhir Dipakai on Bahan Baku: per bahan, its last day of use by sales or
// Catat Masak and how much it used that day.
const getStockLastUsed = asyncHandler(async (_req, res) => {
  res.status(200).json({ success: true, data: await StockItem.findLastUsed() });
});

// Riwayat Pakai of one bahan baku: its last 5 days of use, each with what it
// used and the stock left at the end of the day.
const getStockUsageHistory = asyncHandler(async (req, res, next) => {
  const history = await StockItem.findUsageHistory(Number(req.params.id));
  if (!history) return next(createHttpError(404, "Bahan tidak ditemukan."));
  res.status(200).json({ success: true, data: history });
});

const addStockItem = asyncHandler(async (req, res, next) => {
  const payload = normalizeStockPayload(req.body);
  const validationError = await validateStockPayload(payload);

  if (validationError) return next(validationError);
  payload.merkId = (await merkIdFrom(req.body)) ?? null;

  const reactivated = await StockItem.reactivateByName(payload);
  if (reactivated) {
    emitStockChanged("stock-item-reactivated", reactivated.id);
    return res.status(200).json({
      success: true,
      message: `${reactivated.name} diaktifkan lagi (satuan ${reactivated.unit}).`,
      data: reactivated,
    });
  }

  const stockItem = await StockItem.create(payload).catch(rethrowDuplicateName(payload.name));

  emitStockChanged("stock-item-created", stockItem.id);
  res.status(201).json({
    success: true,
    message: "Stock item added!",
    data: stockItem,
  });
});

// A bahan a recipe uses stays a Bahan Resep, so the recipe editors keep
// showing what the recipes contain. The error, or null.
const recipeUseError = async (id) => {
  const usedBy = [...(await StockItem.findRecipeMenuNames(id)), ...(await StockItem.findSemiItemNames(id))];
  return usedBy.length
    ? createHttpError(409, `Bahan masih dipakai di resep: ${usedBy.join(", ")}. Hapus dari resep terlebih dahulu.`)
    : null;
};

// Edit Bahan: nama, kategori, satuan, minimum and Bahan Resep. A new satuan
// is a Konversi Satuan (unitFactor: 1 old unit in the new one, asked only
// when the server does not convert the pair); stok and COGS never change here.
const updateStockItem = asyncHandler(async (req, res, next) => {
  const { id } = req.params;
  const payload = normalizeStockPayload(req.body);
  payload.unit = payload.unit.toLowerCase();
  const validationError = await validateStockPayload(payload);

  if (validationError) return next(validationError);
  if (payload.unit.length > 30) return next(createHttpError(400, "Satuan maksimal 30 huruf."));
  if (!payload.isRecipeIngredient) {
    const error = await recipeUseError(id);
    if (error) return next(error);
  }

  const merkId = await merkIdFrom(req.body);
  const updated = await StockItem.update(id, { ...payload, unitFactor: req.body.unitFactor, merkId }).catch(
    rethrowDuplicateName(payload.name)
  );

  if (!updated) {
    return next(createHttpError(404, "Stock item not found!"));
  }

  const { item, conversion } = updated;
  const isi = conversion && Number(conversion.factor).toLocaleString("id-ID", { maximumFractionDigits: 3 });
  emitStockChanged("stock-item-updated", item.id);
  res.status(200).json({
    success: true,
    message: conversion
      ? `${item.name} disimpan. Satuan dikonversi: 1 ${conversion.fromUnit} = ${isi} ${item.unit}.`
      : `${item.name} disimpan.`,
    data: item,
  });
});

const updateStockCogs = asyncHandler(async (req, res, next) => {
  // Exact cost: stock_value uses it, unit_cost is stored as whole rupiah.
  const averageCost = toNonNegativeNumber(req.body.averageCost);
  const supplier = String(req.body.supplier || "").trim();
  const stockItem = await StockItem.updateCogs(req.params.id, { averageCost, supplier });

  if (!stockItem) {
    return next(createHttpError(404, "Stock item not found!"));
  }

  emitStockChanged("stock-cogs-updated", stockItem.id);
  res.status(200).json({
    success: true,
    message: "COGS stok berhasil diubah.",
    data: stockItem,
  });
});

// Konversi Satuan: { unit, factor }, 1 old unit = factor new units (asked only
// when the units are not converted by the server, e.g. 1 galon = 19000 ml).
const updateStockUnit = asyncHandler(async (req, res, next) => {
  const unit = String(req.body.unit || "").trim().toLowerCase();
  if (!unit || unit.length > 30) return next(createHttpError(400, "Satuan baru wajib diisi (maksimal 30 huruf)."));

  const converted = await StockItem.convertUnit(req.params.id, { unit, factor: req.body.factor });
  if (!converted) return next(createHttpError(404, "Stock item not found!"));

  const { item, fromUnit, factor } = converted;
  const isi = Number(factor).toLocaleString("id-ID", { maximumFractionDigits: 3 });
  emitStockChanged("stock-unit-converted", item.id);
  res.status(200).json({
    success: true,
    message: `Satuan ${item.name} dikonversi: 1 ${fromUnit} = ${isi} ${item.unit}. Stok, resep, dan riwayat belanja ikut disesuaikan.`,
    data: item,
  });
});

// Bahan Resep on/off. A bahan a recipe still uses stays on, so the recipe
// editors keep showing what the recipes contain.
const updateStockRecipeUse = asyncHandler(async (req, res, next) => {
  const { id } = req.params;
  const isRecipeIngredient = Boolean(req.body.isRecipeIngredient);

  if (!isRecipeIngredient) {
    const error = await recipeUseError(id);
    if (error) return next(error);
  }

  const stockItem = await StockItem.setRecipeIngredient(id, isRecipeIngredient);

  if (!stockItem) {
    return next(createHttpError(404, "Stock item not found!"));
  }

  emitStockChanged("stock-recipe-use-updated", stockItem.id);
  res.status(200).json({
    success: true,
    message: isRecipeIngredient ? "Bahan ditandai sebagai bahan resep." : "Bahan tidak lagi ditandai sebagai bahan resep.",
    data: stockItem,
  });
});

const deleteStockItem = asyncHandler(async (req, res, next) => {
  const { id } = req.params;
  const recipeMenuNames = await StockItem.findRecipeMenuNames(id);

  if (recipeMenuNames.length) {
    return next(
      createHttpError(
        409,
        `Bahan masih dipakai di resep menu: ${recipeMenuNames.join(", ")}. Hapus dari resep terlebih dahulu.`
      )
    );
  }

  const semiItemNames = await StockItem.findSemiItemNames(id);
  if (semiItemNames.length) {
    return next(
      createHttpError(
        409,
        `Bahan masih dipakai di bahan olahan: ${semiItemNames.join(", ")}. Hapus dari komposisinya terlebih dahulu.`
      )
    );
  }

  const deleted = await StockItem.remove(id);

  if (!deleted) {
    return next(createHttpError(404, "Stock item not found!"));
  }

  emitStockChanged("stock-item-deleted", Number(id));
  res.status(200).json({ success: true, message: "Stock item deleted!" });
});

module.exports = {
  addStockItem,
  deleteStockItem,
  getStockItemUsage,
  getStockLastUsed,
  getStockUsageHistory,
  getStockItems,
  updateStockCogs,
  updateStockRecipeUse,
  updateStockItem,
  updateStockUnit,
};
