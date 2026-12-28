// payment_source_actuals: the real figures an admin types per rekening and
// month in Dashboard → Gap Rekening, next to what the POS counted:
//   item = 'saldo'   the real saldo at the end of that month
//   item = <channel> the money really received (qris, shopeefood, tunai, ...)
// No row: nothing typed, the POS figure counts. See paymentSource.gap.
// payment_gap_matches: Cocokkan dengan AI, one row per scope ('summary' or
// a month) with the state of its last run and its last result (JSON as text).
// See paymentSource.match.
const ensurePaymentActualsSchema = async (db) => {
  await db.query(`CREATE TABLE IF NOT EXISTS payment_source_actuals (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    payment_source_id INT UNSIGNED NOT NULL,
    month CHAR(7) NOT NULL,
    item VARCHAR(80) NOT NULL,
    amount DECIMAL(14,2) NOT NULL,
    user_id INT UNSIGNED NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_payment_source_actuals (payment_source_id, month, item),
    FOREIGN KEY (payment_source_id) REFERENCES meta_data_payment_source(id) ON DELETE RESTRICT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS payment_gap_matches (
    scope VARCHAR(20) PRIMARY KEY,
    status VARCHAR(10) NOT NULL DEFAULT 'new',
    run_id CHAR(36) NULL,
    result LONGTEXT NULL,
    message VARCHAR(255) NULL,
    user_id INT UNSIGNED NULL,
    started_at DATETIME NULL,
    finished_at DATETIME NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB`);
};

module.exports = { ensurePaymentActualsSchema };
