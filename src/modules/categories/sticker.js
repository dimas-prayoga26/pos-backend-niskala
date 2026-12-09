// Stiker cup: the menus of a category with printSticker get one sticker per
// portion at the barista's printer. Admins choose the categories in
// Pengaturan → Stiker (categories.print_sticker). A category never set (NULL)
// takes it from its name: drinks made at the bar, not bottled or canned ones,
// and never Kategori Promo (a package's menus decide) or add-ons.
const NO_STICKER_NAMES = /botol|kaleng|bottle|\bcan\b|add.?ons?|topping|tambahan|extra|catering/i;
const DRINK_NAMES = /coffee|kopi|\btea\b|\bteh\b|matcha|minuman|beverage|drink|juice|\bjus\b|milk|susu|latte|soda|smoothie/i;

const printStickerOf = ({ value, name, isBundle }) => {
  if (value !== null && value !== undefined) return Boolean(Number(value));
  const categoryName = String(name || "");
  if (isBundle || NO_STICKER_NAMES.test(categoryName)) return false;
  return DRINK_NAMES.test(categoryName);
};

module.exports = { printStickerOf };
