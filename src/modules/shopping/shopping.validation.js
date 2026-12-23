// Input normalization for purchases. Every helper throws http-errors 400.
const createError = require("http-errors");
const { areConvertible, convertBetweenUnits } = require("../../shared/utils/units");
const { toTitleName } = require("../../shared/utils/names");
const { clean, dateKey, number } = require("../../shared/utils/validate");
const { SUPPLY_CATEGORIES } = require("../stock/supply.repository");

const unit = value => clean(value, 30, "Satuan").toLowerCase();
const reference = (id, name, idKey, nameKey, label) => {
  if (id != null && id !== "") {
    if (name != null && name !== "") throw createError(400, `${label}: pilih ID atau nama baru.`);
    return { [idKey]: number(id, 1, 4294967295, 0, label) };
  }
  return { [nameKey]: clean(name, 150, label) };
};
// Strict conversion: incompatible units are rejected (orders convert leniently).
const convertQuantity = (qty, from, to) => {
  const a = unit(from), b = unit(to);
  let converted = qty;
  if (a !== b) {
    if (!areConvertible(a, b)) {
      throw createError(400, `Satuan ${from} tidak cocok dengan stok ${to}. Gunakan satuan stok atau satuan yang bisa dikonversi.`);
    }
    converted = convertBetweenUnits(qty, a, b);
  }
  return number(converted, 0.01, 9999999999.99, 2, "Qty setelah konversi (minimal 0,01 satuan stok)");
};
const STATUSES = ["draft", "posted"];
// Footer: ongkir, Diskon Nota (Rp or %) and PPN (%). Only non-default values
// are returned, so the payload hash of a nota without them stays as before.
const normalizeAdjustments = body => {
  const discountType = body.discountType == null || body.discountType === "" ? "amount" : body.discountType;
  if (!["amount", "percent"].includes(discountType)) throw createError(400, "Jenis diskon harus Rp atau %.");
  const optional = (value, max, label) => (value == null || value === "" ? 0 : number(value, 0, max, 2, label));
  const adjustments = {
    shippingCost: optional(body.shippingCost, 999999999999.99, "Ongkos kirim"),
    discountType,
    discountValue: optional(body.discountValue, discountType === "percent" ? 100 : 999999999999.99, "Diskon nota"),
    taxPercent: optional(body.taxPercent, 100, "PPN"),
  };
  const isDefault = !adjustments.shippingCost && !adjustments.discountValue && !adjustments.taxPercent;
  return isDefault ? null : adjustments;
};
// One nota: the header is shared by belanja bahan baku and perlengkapan;
// normalizeItem reads a line (stockItemId or supplyItemId). status "draft"
// keeps the nota without moving stock or saldo until it is posted.
// requireRequestId is false when an existing draft is changed.
const normalizeNota = (body, normalizeItem, { requireRequestId = true } = {}) => {
  const requestId = requireRequestId ? clean(body.requestId, 64, "ID permintaan") : undefined;
  if (requireRequestId && !/^[a-zA-Z0-9-]{16,64}$/.test(requestId)) throw createError(400, "ID permintaan tidak valid.");
  // One belanja with bahan baku and barang Lainnya is saved as two nota that
  // share a belanjaKey; the Semua history shows them as one struk.
  const belanjaKey = body.belanjaKey == null || body.belanjaKey === "" ? undefined : String(body.belanjaKey);
  if (belanjaKey !== undefined && !/^[a-zA-Z0-9-]{16,64}$/.test(belanjaKey)) throw createError(400, "ID belanja tidak valid.");
  const date = dateKey(body.date);
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) throw createError(400, "Isi 1 sampai 100 barang.");
  const status = body.status == null || body.status === "" ? "posted" : body.status;
  if (!STATUSES.includes(status)) throw createError(400, "Status nota harus draft atau posted.");
  const adjustments = normalizeAdjustments(body);
  return {
    ...(requireRequestId && { requestId }),
    ...(belanjaKey && { belanjaKey }),
    date, ...reference(body.suplierId, body.suplierName, "suplierId", "suplierName", "Toko/sumber"),
    // A payment source (Kasir, Rekening Penjualan, ...) also posts saldo
    // keluar; a free-text paymentMethod (older clients) only labels the nota.
    ...(body.paymentSourceId != null && body.paymentSourceId !== ""
      ? { paymentSourceId: number(body.paymentSourceId, 1, 4294967295, 0, "Sumber pembayaran") }
      : { paymentMethod: clean(body.paymentMethod, 80, "Sumber pembayaran") }),
    note: body.note ? clean(body.note, 500, "Catatan") : "",
    items: body.items.map(normalizeItem),
    ...(adjustments && { adjustments }),
    ...(status === "draft" && { status }),
  };
};
// The new kategori of barang Lainnya on a posted nota: [{ id: its line, category }].
const lineCategories = value => {
  if (!Array.isArray(value) || value.length > 100) throw createError(400, "Kategori barang tidak valid.");
  return value.map(line => {
    if (!SUPPLY_CATEGORIES.includes(line?.category)) {
      throw createError(400, `Kategori harus ${SUPPLY_CATEGORIES.join(", ")}.`);
    }
    return { id: number(line.id, 1, 4294967295, 0, "ID item belanja"), category: line.category };
  });
};
// Ubah of a posted nota: only its tanggal, toko, sumber pembayaran, catatan
// and the kategori of its barang Lainnya, each kept when it is not sent.
const normalizeNotaPatch = body => {
  const sent = key => body != null && key in body;
  const patch = {
    ...(sent("date") && { date: dateKey(body.date) }),
    ...((sent("suplierId") || sent("suplierName")) &&
      reference(body.suplierId, body.suplierName, "suplierId", "suplierName", "Toko/sumber")),
    ...(sent("paymentSourceId") && { paymentSourceId: number(body.paymentSourceId, 1, 4294967295, 0, "Sumber pembayaran") }),
    ...(sent("note") && { note: body.note ? clean(body.note, 500, "Catatan") : "" }),
    ...(sent("categories") && body.categories?.length !== 0 && { categories: lineCategories(body.categories) }),
  };
  if (!Object.keys(patch).length) throw createError(400, "Tidak ada yang diubah.");
  return patch;
};
// Isi per kemasan (optional): the line is quantity packages (unit: dus,
// pack, ...) of packSize packUnit each (isi 24 botol); packUnit defaults to
// the item's stock unit.
const packOf = item =>
  item?.packSize == null || item.packSize === ""
    ? {}
    : {
      packSize: number(item.packSize, 0.001, 1000000, 3, "Isi per kemasan"),
      ...(item?.packUnit ? { packUnit: unit(item.packUnit) } : {}),
    };
const round3 = value => Math.round(value * 1000) / 1000;
// The stock quantity of a line: packages x isi, else the quantity, in the stock unit.
const stockQuantityOf = ({ quantity, unit: lineUnit, packSize, packUnit }, stockUnit) =>
  packSize
    ? convertQuantity(round3(quantity * packSize), packUnit || stockUnit, stockUnit)
    : convertQuantity(quantity, lineUnit, stockUnit);
// A line kept as spending only (rekap belanja) has no stock quantity (NULL):
// it never moved the stock, unlike a line that brought in 0.
const isSpendingOnly = line => line.stock_quantity == null;
const stockQuantityValue = value => (value == null ? null : Number(value));
// Harga total of a line (optional): kept as typed, so a price per gr or ml
// with more than 2 decimals does not change it (19.000 ml for Rp 8.000).
const totalOf = item =>
  item?.total == null || item.total === "" ? {} : { total: number(item.total, 0, 999999999999.99, 2, "Harga total") };
// Merk (optional): an existing merkId or a new merkName; nothing when both
// are blank, so the payload hash of a line without merk stays as before.
const merkOf = item => {
  const hasId = item?.merkId != null && item.merkId !== "";
  const hasName = item?.merkName != null && String(item.merkName).trim() !== "";
  if (hasId && hasName) throw createError(400, "Merk: pilih ID atau nama baru.");
  if (hasId) return { merkId: number(item.merkId, 1, 4294967295, 0, "Merk") };
  return hasName ? { merkName: clean(item.merkName, 150, "Merk") } : {};
};
// Catatan of one barang (optional, 255): blank is none, left out of the line
// so the payload hash of a line without catatan stays as before.
const LINE_NOTE_MAX = 255;
const lineNoteOf = value => {
  if (value == null || (typeof value === "string" && !value.trim())) return "";
  return clean(typeof value === "string" ? value : String(value), LINE_NOTE_MAX, "Catatan barang");
};
const noteOf = item => {
  const note = lineNoteOf(item?.note);
  return note ? { note } : {};
};
// unitRequired false: a line without unit takes its item's unit (Lainnya).
const normalizeLine = (item, idKey, { unitRequired = true } = {}) => ({
  ...reference(item?.[idKey], item?.itemName, idKey, "itemName", "Barang"),
  ...merkOf(item),
  ...noteOf(item),
  quantity: number(item?.quantity, 0.001, 999999999, 3, "Qty"),
  ...(unitRequired || item?.unit ? { unit: unit(item?.unit) } : {}),
  ...packOf(item),
  unitPrice: number(item?.unitPrice, 0, 999999999999.99, 2, "Harga satuan"),
  ...totalOf(item),
});
// A new bahan baku (itemName) is saved in Title Case.
const normalizePurchase = (body, options) => normalizeNota(body, item => {
  const line = normalizeLine(item, "stockItemId");
  return line.itemName ? { ...line, itemName: toTitleName(line.itemName) } : line;
}, options);
// Barang Lainnya need no unit; a new one (itemName) needs its category.
const normalizeSupplyPurchase = (body, options) => normalizeNota(body, item => {
  const line = normalizeLine(item, "supplyItemId", { unitRequired: false });
  if (!line.itemName) return line;
  if (!SUPPLY_CATEGORIES.includes(item?.category)) {
    throw createError(400, `Pilih kategori ${line.itemName}: ${SUPPLY_CATEGORIES.join(", ")}.`);
  }
  return { ...line, category: item.category };
}, options);
// packSize in a patch is in the stock unit; null or "" drops it, absent keeps
// it. The merk the same way: merkId or merkName sets it, both blank drop it.
const merkPatchOf = body => {
  if (!body || !("merkId" in body || "merkName" in body)) return {};
  const merk = merkOf(body);
  return { merk: merk.merkId || merk.merkName ? merk : null };
};
// spendingOnly: a rekap belanja line, whose gramasi may be 0 (not known).
const normalizeItemPatch = (body, { unitRequired = true, spendingOnly = false } = {}) => ({
  quantity: number(body?.quantity, spendingOnly ? 0 : 0.001, 999999999, 3, "Qty"),
  ...(unitRequired || body?.unit ? { unit: unit(body?.unit) } : {}),
  ...(body && "packSize" in body
    ? { packSize: body.packSize == null || body.packSize === "" ? null : number(body.packSize, 0.001, 1000000, 3, "Isi per kemasan") }
    : {}),
  unitPrice: number(body?.unitPrice, 0, 999999999999.99, 2, "Harga satuan"),
  ...totalOf(body),
  ...merkPatchOf(body),
  // The catatan stays unless the patch sends it; blank clears it.
  ...(body && "note" in body ? { note: lineNoteOf(body.note) } : {}),
});

module.exports = {
  clean,
  convertQuantity,
  merkOf,
  normalizeItemPatch,
  normalizeNotaPatch,
  normalizePurchase,
  normalizeSupplyPurchase,
  number,
  round3,
  stockQuantityOf,
  stockQuantityValue,
  isSpendingOnly,
};
