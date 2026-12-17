const createHttpError = require("http-errors");
const { emitRealtimeEvent } = require("../../infrastructure/realtime/socket");
const asyncHandler = require("../../shared/http/asyncHandler");
const { getUserRole } = require("../../shared/middleware/authorize");
const menuService = require("./menu.service");
const { addServiceLineToMenus } = require("./menu.serviceLines");

const getMenuItems = asyncHandler(async (req, res) => {
  const { categoryId } = req.query;
  // Menu → Menu Items lists the unavailable menus too (admins and kasir).
  const includeUnavailable =
    req.query.includeUnavailable === "true" && ["admin", "cashier"].includes(getUserRole(req));
  const menuItems = categoryId
    ? await menuService.findByCategoryId(categoryId, { includeUnavailable })
    : await menuService.findAll({ includeUnavailable });

  res.status(200).json({ success: true, data: menuItems });
});

const addMenuItem = asyncHandler(async (req, res) => {
  const menuItem = await menuService.create(req.body);

  emitRealtimeEvent("menu:changed", {
    action: "menu-item-created",
    menuItemId: menuItem.id,
  });
  res.status(201).json({ success: true, message: "Menu item added!", data: menuItem });
});

const updateMenuItem = asyncHandler(async (req, res, next) => {
  const menuItem = await menuService.update(req.params.id, req.body);

  if (!menuItem) {
    return next(createHttpError(404, "Menu item not found!"));
  }

  emitRealtimeEvent("menu:changed", {
    action: "menu-item-updated",
    menuItemId: menuItem.id,
  });
  res.status(200).json({ success: true, message: "Menu item updated!", data: menuItem });
});

// { stockItemId, quantity, appliesTo: semua | dine_in | take_away, menuItemIds }:
// one bahan baku into the recipe of many menus (Tambah ke banyak menu).
const addMenuServiceLines = asyncHandler(async (req, res) => {
  const result = await addServiceLineToMenus(req.body);
  if (result.added.length) {
    emitRealtimeEvent("menu:changed", { action: "menu-service-lines-added", menuItemIds: result.added });
  }
  res.status(200).json({ success: true, message: `Bahan ditambahkan ke ${result.added.length} menu.`, data: result });
});

// { isAvailable }: the switch on a promo card (Menu → Promo).
const setMenuItemAvailability = asyncHandler(async (req, res, next) => {
  const menuItem = await menuService.setAvailable(req.params.id, req.body?.isAvailable);

  if (!menuItem) {
    return next(createHttpError(404, "Menu item not found!"));
  }

  emitRealtimeEvent("menu:changed", {
    action: "menu-item-updated",
    menuItemId: menuItem.id,
  });
  res.status(200).json({ success: true, message: "Menu item updated!", data: menuItem });
});

// Riwayat of a promo card: ?page=&perPage= (newest first).
const getMenuItemSales = asyncHandler(async (req, res, next) => {
  const page = Number(req.query.page) || 1;
  const perPage = Number(req.query.perPage) || 20;
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(perPage) || perPage < 1 || perPage > 100) {
    return next(createHttpError(400, "Halaman riwayat tidak valid."));
  }

  const sales = await menuService.listSales(req.params.id, { page, perPage });
  if (!sales) {
    return next(createHttpError(404, "Menu item not found!"));
  }

  res.set("Cache-Control", "no-store");
  res.status(200).json({ success: true, data: sales });
});

const deleteMenuItem = asyncHandler(async (req, res, next) => {
  const { id } = req.params;
  const deleted = await menuService.remove(id);

  if (!deleted) {
    return next(createHttpError(404, "Menu item not found!"));
  }

  emitRealtimeEvent("menu:changed", {
    action: "menu-item-deleted",
    menuItemId: Number(id),
  });
  res.status(200).json({ success: true, message: "Menu item deleted!" });
});

const uploadMenuImage = asyncHandler(async (req, res, next) => {
  if (!req.file) {
    return next(createHttpError(400, "Image file is required!"));
  }

  res.status(201).json({
    success: true,
    message: "Image uploaded!",
    data: {
      imagePath: `/uploads/menu/${req.file.filename}`,
    },
  });
});

module.exports = {
  addMenuItem,
  deleteMenuItem,
  getMenuItemSales,
  getMenuItems,
  setMenuItemAvailability,
  addMenuServiceLines,
  updateMenuItem,
  uploadMenuImage,
};
