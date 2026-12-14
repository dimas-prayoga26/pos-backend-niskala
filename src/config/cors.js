const config = require("./env");

// Local and private-LAN Vite dev servers (ports 5170-5179) let tablets on the
// same Wi-Fi reach a development API. In production they are refused: any
// device on the cafe Wi-Fi could serve such a page and call the API with a
// logged-in cashier's cookie. There only CORS_ORIGINS (the real POS address)
// may call it.
const isLocalViteOrigin = (origin = "") =>
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):517\d$/.test(origin);
const isPrivateLanViteOrigin = (origin = "") =>
  /^http:\/\/(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}):517\d$/.test(
    origin
  );

// A request without an Origin (same origin, server to server) needs no CORS.
const isAllowedOrigin = (origin, { nodeEnv = config.nodeEnv, origins = config.corsOrigins } = {}) => {
  if (!origin || origins.includes(origin)) return true;
  if (nodeEnv === "production") return false;
  return isLocalViteOrigin(origin) || isPrivateLanViteOrigin(origin);
};

const corsOptions = {
  credentials: true,
  origin(origin, callback) {
    if (isAllowedOrigin(origin)) {
      callback(null, true);
      return;
    }

    callback(new Error("Not allowed by CORS"));
  },
};

module.exports = { corsOptions, isAllowedOrigin };
