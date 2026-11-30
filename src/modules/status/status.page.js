// The page a browser gets at the API's address (api-pos.coffeeniskala.com):
// a plug in its socket when the server reaches its database, pulled out
// when it does not. Nothing in it comes from a request.

const COLORS = {
  connected: "#34d399",
  disconnected: "#f87171",
};

const PLUG_CONNECTED = `
<svg viewBox="0 0 440 200" role="img" aria-label="Steker tersambung ke stopkontak">
  <circle cx="206" cy="100" r="74" fill="${COLORS.connected}" fill-opacity="0.10"/>
  <path d="M10 150 C 60 150 70 100 120 100" fill="none" stroke="${COLORS.connected}" stroke-width="7" stroke-linecap="round"/>
  <rect x="120" y="72" width="86" height="56" rx="12" fill="#2b2b2b" stroke="#f5f5f5" stroke-width="3"/>
  <line x1="142" y1="88" x2="142" y2="112" stroke="#6b6b6b" stroke-width="3" stroke-linecap="round"/>
  <line x1="156" y1="88" x2="156" y2="112" stroke="#6b6b6b" stroke-width="3" stroke-linecap="round"/>
  <rect x="206" y="60" width="94" height="80" rx="14" fill="#2b2b2b" stroke="#f5f5f5" stroke-width="3"/>
  <circle cx="280" cy="80" r="6" fill="${COLORS.connected}"/>
  <path d="M300 100 C 350 100 370 60 430 60" fill="none" stroke="${COLORS.connected}" stroke-width="7" stroke-linecap="round"/>
  <circle cx="206" cy="30" r="18" fill="${COLORS.connected}"/>
  <path d="M198 30 L204 36 L215 24" fill="none" stroke="#101010" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const PLUG_DISCONNECTED = `
<svg viewBox="0 0 440 200" role="img" aria-label="Steker tercabut dari stopkontak">
  <path d="M10 150 C 50 150 60 100 100 100" fill="none" stroke="#6b6b6b" stroke-width="7" stroke-linecap="round"/>
  <rect x="100" y="72" width="86" height="56" rx="12" fill="#2b2b2b" stroke="#f5f5f5" stroke-width="3"/>
  <line x1="122" y1="88" x2="122" y2="112" stroke="#6b6b6b" stroke-width="3" stroke-linecap="round"/>
  <line x1="136" y1="88" x2="136" y2="112" stroke="#6b6b6b" stroke-width="3" stroke-linecap="round"/>
  <rect x="186" y="83" width="24" height="9" rx="2" fill="#d4d4d4"/>
  <rect x="186" y="108" width="24" height="9" rx="2" fill="#d4d4d4"/>
  <line x1="218" y1="100" x2="244" y2="100" stroke="${COLORS.disconnected}" stroke-width="3" stroke-linecap="round" stroke-dasharray="3 7"/>
  <rect x="252" y="60" width="94" height="80" rx="14" fill="#2b2b2b" stroke="#f5f5f5" stroke-width="3"/>
  <rect x="248" y="82" width="14" height="11" rx="2" fill="#1f1f1f"/>
  <rect x="248" y="107" width="14" height="11" rx="2" fill="#1f1f1f"/>
  <circle cx="326" cy="80" r="6" fill="${COLORS.disconnected}"/>
  <path d="M346 100 C 385 100 395 60 430 60" fill="none" stroke="#6b6b6b" stroke-width="7" stroke-linecap="round"/>
  <circle cx="230" cy="30" r="18" fill="${COLORS.disconnected}"/>
  <path d="M223 23 L237 37 M237 23 L223 37" fill="none" stroke="#101010" stroke-width="4" stroke-linecap="round"/>
</svg>`;

const STATES = {
  connected: {
    title: "Terhubung",
    detail: "Server dan database berjalan normal.",
    color: COLORS.connected,
    image: PLUG_CONNECTED,
  },
  disconnected: {
    title: "Terputus",
    detail: "Server berjalan, tetapi database tidak bisa dihubungi.",
    color: COLORS.disconnected,
    image: PLUG_DISCONNECTED,
  },
};

// The page looks again on its own every 30 seconds.
const REFRESH_SECONDS = 30;

const timeInJakarta = (date) =>
  new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);

const renderStatusPage = ({ connected, checkedAt = new Date() }) => {
  const state = connected ? STATES.connected : STATES.disconnected;

  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="${REFRESH_SECONDS}">
<title>API POS · ${state.title}</title>
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex; align-items: center; justify-content: center;
    background: #1f1f1f; color: #f5f5f5;
    font-family: Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  main {
    width: 100%; max-width: 480px; box-sizing: border-box; padding: 40px 24px;
    display: flex; flex-direction: column; align-items: center; gap: 32px; text-align: center;
  }
  .label { margin: 0; font-size: 13px; letter-spacing: 0.12em; text-transform: uppercase; color: #ababab; }
  svg { width: 100%; max-width: 400px; height: auto; }
  .status { display: flex; flex-direction: column; align-items: center; gap: 10px; }
  h1 { margin: 0; display: flex; align-items: center; gap: 12px; font-size: 32px; font-weight: 600; }
  .dot { width: 14px; height: 14px; border-radius: 50%; background: ${state.color}; }
  .detail { margin: 0; font-size: 15px; color: #d4d4d4; }
  .checked { margin: 0; font-size: 13px; color: #ababab; }
</style>
</head>
<body>
<main>
  <p class="label">API POS</p>
  ${state.image}
  <div class="status">
    <h1><span class="dot" aria-hidden="true"></span>${state.title}</h1>
    <p class="detail">${state.detail}</p>
    <p class="checked">Dicek ${timeInJakarta(checkedAt)} WIB</p>
  </div>
</main>
</body>
</html>
`;
};

module.exports = { renderStatusPage };
