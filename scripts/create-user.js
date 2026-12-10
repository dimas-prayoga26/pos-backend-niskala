#!/usr/bin/env node
// Makes a login account in the database of .env (or of DB_NAME etc. given on
// the command line) through the app's own user service, for a POS whose
// accounts can no longer be made from the app: only an admin makes accounts,
// and nobody knows an admin password yet.
//
//   node scripts/create-user.js --email kasir@example.com --name "Kasir"
//   options: --role Admin|Cashier (default Admin)   --phone <no HP> (default -)
//            --password <password> (default: a new one, printed once)
//            --reset   the account exists already: give it this new password
//
// Without --reset an email already in use is left alone.
const crypto = require("crypto");
const path = require("path");
const backend = path.join(__dirname, "..");
require(path.join(backend, "node_modules/dotenv")).config({ path: path.join(backend, ".env") });
const config = require("../src/config/env");
const { pool } = require("../src/infrastructure/database/pool");
const User = require("../src/modules/users/user.repository");
const userService = require("../src/modules/users/user.service");

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

// The command line stands in for an admin: whoever can run it has the database.
const COMMAND_LINE_ADMIN = { role: "Admin" };

const newPassword = () => crypto.randomBytes(12).toString("base64url").slice(0, 14);

const main = async () => {
  const email = String(option("--email") || "").trim().toLowerCase();
  if (!email) throw new Error("Email wajib: --email <email>");
  const given = option("--password");
  const password = given || newPassword();
  if (password.length < 6) throw new Error("Password minimal 6 karakter.");

  const existing = await User.findByEmail(email);
  let user;
  if (existing && !args.includes("--reset")) {
    throw new Error(`Akun ${email} sudah ada; tambahkan --reset untuk memberi password baru.`);
  } else if (existing) {
    user = await userService.update(existing.id, {
      name: option("--name") || existing.name,
      phone: option("--phone") || existing.phone,
      email,
      role: option("--role") || existing.role,
      password,
    });
    console.log(`Password baru untuk ${user.email} (${user.role}) di database ${config.dbName}.`);
  } else {
    user = await userService.register(
      {
        name: option("--name") || email.split("@")[0],
        phone: option("--phone") || "-",
        email,
        password,
        role: option("--role") || "Admin",
      },
      COMMAND_LINE_ADMIN
    );
    console.log(`Akun ${user.email} (${user.role}) dibuat di database ${config.dbName}.`);
  }
  if (!given) console.log(`Password (hanya ditampilkan sekali): ${password}`);
};

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
