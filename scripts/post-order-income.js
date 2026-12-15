// Saldo masuk for the orders already sold since FUND_START (1 Desember 2026):
// each order's uang bersih into Uang Tunai (Kasir) or Rek. Penjualan, as new
// orders do (modules/paymentSources/paymentSource.orderIncome). Only what is
// missing is posted, so running it again changes nothing.
//   node scripts/post-order-income.js           dry run (rolled back)
//   node scripts/post-order-income.js --apply   post
require("dotenv").config();
const { pool } = require("../src/infrastructure/database/pool");
const { FUND_START, syncOrderIncome } = require("../src/modules/paymentSources/paymentSource.orderIncome");

const APPLY = process.argv.includes("--apply");
const rupiah = (value) => `Rp ${Math.round(value).toLocaleString("id-ID")}`;

(async () => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [orders] = await connection.query(
      "SELECT id FROM orders WHERE order_date >= ? ORDER BY order_date, id",
      [FUND_START]
    );
    let posted = 0;
    for (const { id } of orders) {
      posted += (await syncOrderIncome(connection, id)).length;
    }
    const [sources] = await connection.query("SELECT name, balance FROM meta_data_payment_source ORDER BY sort_order, id");
    console.log(`${APPLY ? "APPLY" : "DRY RUN"}: ${orders.length} order sejak ${FUND_START}, ${posted} saldo masuk dicatat`);
    for (const source of sources) console.log(`  saldo ${source.name}: ${rupiah(Number(source.balance))}`);
    if (APPLY) await connection.commit();
    else await connection.rollback();
  } catch (error) {
    await connection.rollback();
    console.error("ERR", error.message);
    process.exitCode = 1;
  } finally {
    connection.release();
    await pool.end();
  }
})();
