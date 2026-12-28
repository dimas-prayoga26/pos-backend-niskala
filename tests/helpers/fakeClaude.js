// Stands in for the Claude API and Google Sheets: nothing leaves the machine
// and nothing is billed. ANTHROPIC_BASE_URL and GOOGLE_SHEETS_URL of the server
// under test point here.
const http = require("node:http");

const KEY = "sk-ant-uji-1234";
const SHEET_ID = "lembarUjiGapRekening12345";

// state.tabs: { <gid>: { name, csv } } (a gid not there: Google's sign-in page).
// state.answer(body): what Claude gives for a request, as an object; or
// { stopReason } for one it gives no answer to.
const startFakeClaude = (port) => {
  const state = { requests: [], tabs: {}, answer: () => ({}) };
  const json = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const stream = (res, model, answer) => {
    const events = [
      ["message_start", {
        message: {
          id: "msg_uji", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      }],
      ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { index: 0, delta: { type: "text_delta", text: answer.stopReason ? "" : JSON.stringify(answer) } }],
      ["content_block_stop", { index: 0 }],
      ["message_delta", { delta: { stop_reason: answer.stopReason || "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } }],
      ["message_stop", {}],
    ];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.end();
  };

  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/v1/")) {
      if (req.headers.authorization !== `Bearer ${KEY}` && req.headers["x-api-key"] !== KEY) {
        return json(res, 401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
      }
      if (url.pathname === "/v1/models") {
        return json(res, 200, { data: [], has_more: false, first_id: null, last_id: null });
      }
      const body = JSON.parse(text);
      state.requests.push(body);
      return stream(res, body.model, await state.answer(body));
    }
    const page = (type, content) => {
      res.writeHead(200, { "Content-Type": `${type}; charset=utf-8` });
      res.end(content);
    };
    if (url.pathname === `/spreadsheets/d/${SHEET_ID}/htmlview`) {
      const tabs = Object.entries(state.tabs).map(
        ([gid, { name }]) => `items.push({name: "${name}", pageUrl: "https:\\/\\/docs", gid: "${gid}",initialSheet: false});`
      );
      return page("text/html", `<html><script>${tabs.join("")}</script></html>`);
    }
    const tab = url.pathname === `/spreadsheets/d/${SHEET_ID}/export` && state.tabs[url.searchParams.get("gid")];
    return tab ? page("text/csv", tab.csv) : page("text/html", "<html>Sign in</html>");
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () =>
      resolve({ state, url: `http://127.0.0.1:${port}`, stop: () => new Promise((done) => server.close(done)) })
    );
  });
};

module.exports = {
  KEY,
  SHEET_LINK: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit?gid=600#gid=600`,
  startFakeClaude,
};
