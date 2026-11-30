const asyncHandler = require("../../shared/http/asyncHandler");
const { renderStatusPage } = require("./status.page");
const statusService = require("./status.service");

// GET /: a browser gets the status page (Terhubung / Terputus, 503 while the
// database is out of reach); anything else the JSON greeting, as always.
const getRoot = asyncHandler(async (req, res) => {
  res.vary("Accept");
  if (req.accepts(["json", "html"]) !== "html") {
    res.json({ message: "Hello from POS Server!" });
    return;
  }

  const { connected, checkedAt } = await statusService.checkDatabase();
  res.set("Cache-Control", "no-store");
  res.status(connected ? 200 : 503).type("html").send(renderStatusPage({ connected, checkedAt }));
});

module.exports = { getRoot };
