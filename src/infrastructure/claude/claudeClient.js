// The Claude API, called with the key an admin saved in Pengaturan → API.
// askJson gets an answer in the shape of a JSON schema; whoever calls it still
// checks the figures in it. Errors carry a message for the screen.
const createHttpError = require("http-errors");
const logger = require("../../shared/logger");

const MODEL = "claude-opus-5-6";
const MAX_TOKENS = 32000;
const TIMEOUT_MS = 4 * 60 * 1000;

// Loaded when first used: the rest of the POS runs without the package.
const loadSdk = () => require("@anthropic-ai/sdk");
const clientFor = (apiKey) => new (loadSdk())({ apiKey, authToken: null, maxRetries: 1 });

const toHttpError = (error) => {
  if (createHttpError.isHttpError(error)) return error;
  const sdk = loadSdk();
  logger.warn("Claude API call failed", { name: error?.name, status: error?.status, type: error?.type });

  if (error instanceof sdk.AuthenticationError) {
    return createHttpError(502, "API key Claude ditolak. Cek lagi di Pengaturan → API.");
  }
  if (error instanceof sdk.PermissionDeniedError) {
    return createHttpError(502, "API key Claude ini tidak punya izin untuk model yang dipakai.");
  }
  if (error instanceof sdk.PaymentRequiredError || /credit balance/i.test(error?.message || "")) {
    return createHttpError(502, "Saldo API Claude habis. Isi dulu di Claude Console.");
  }
  if (error instanceof sdk.RateLimitError) {
    return createHttpError(502, "Batas pemakaian API Claude tercapai. Coba lagi sebentar.");
  }
  if (error instanceof sdk.APIUserAbortError) {
    return createHttpError(504, "Claude terlalu lama menjawab. Coba lagi.");
  }
  if (error instanceof sdk.APIConnectionError) {
    return createHttpError(502, "Claude tidak bisa dihubungi. Cek koneksi server.");
  }
  if (error instanceof sdk.APIError) {
    return createHttpError(502, `Claude gagal menjawab${error.status ? ` (${error.status})` : ""}. Coba lagi.`);
  }
  return createHttpError(502, "Jawaban Claude tidak bisa dibaca. Coba lagi.");
};

// The answer as parsed JSON.
const askJson = async ({ apiKey, system, prompt, schema }) => {
  try {
    const message = await clientFor(apiKey)
      .beta.messages.stream(
        {
          model: MODEL,
          max_tokens: MAX_TOKENS,
          system,
          messages: [{ role: "user", content: prompt }],
          output_config: { effort: "medium", format: { type: "json_schema", schema } },
          // A request the model declines is answered by another one.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal: AbortSignal.timeout(TIMEOUT_MS) }
      )
      .finalMessage();
    if (message.stop_reason !== "end_turn") {
      logger.warn("Claude gave no usable answer", { stopReason: message.stop_reason });
      throw createHttpError(502, "Claude tidak memberi jawaban yang bisa dipakai. Coba lagi.");
    }
    return JSON.parse(message.content.filter((block) => block.type === "text").at(-1).text);
  } catch (error) {
    throw toHttpError(error);
  }
};

// Free of charge: only asks which models the key may use.
const checkKey = async (apiKey) => {
  try {
    await clientFor(apiKey).models.list({ limit: 1 }, { timeout: 15000 });
  } catch (error) {
    throw toHttpError(error);
  }
};

module.exports = { askJson, checkKey };
