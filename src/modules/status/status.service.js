const { pool } = require("../../infrastructure/database/pool");
const logger = require("../../shared/logger");

// Whether the server reaches its database: a SELECT 1 that answers within
// timeoutMs. The answer is kept for cacheMs, and visitors arriving while one
// check runs share it, so the page cannot be used to load the database.
const createDatabaseCheck = ({ query, timeoutMs = 3000, cacheMs = 5000, now = Date.now } = {}) => {
  let last = null;
  let running = null;

  const ping = async () => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
    });
    try {
      await Promise.race([query(), timeout]);
      return true;
    } catch (error) {
      logger.warn("Database check failed", { error: error.message });
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  return async () => {
    if (last && last.expiresAt > now()) return last.result;
    if (!running) {
      running = ping().then((connected) => {
        last = { result: { connected, checkedAt: new Date(now()) }, expiresAt: now() + cacheMs };
        running = null;
        return last.result;
      });
    }
    return running;
  };
};

const checkDatabase = createDatabaseCheck({ query: () => pool.query("SELECT 1") });

module.exports = { checkDatabase, createDatabaseCheck };
