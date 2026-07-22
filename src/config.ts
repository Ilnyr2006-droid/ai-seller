import dotenv from "dotenv";

dotenv.config();

if (!process.env.OPENAI_API_KEY) {
  console.warn("[config] Missing required env var: OPENAI_API_KEY");
}

if (!process.env.TELEGRAM_CHAT_BOT_TOKEN && !process.env.TELEGRAM_BOT_TOKEN) {
  console.warn("[config] Missing Telegram bot token: set TELEGRAM_CHAT_BOT_TOKEN or TELEGRAM_BOT_TOKEN");
}

if (!process.env.TELEGRAM_CHAT_ID) {
  console.warn(
    "[config] Missing TELEGRAM_CHAT_ID. The bot can still learn the manager group after the first message in that group."
  );
}

export const config = {
  port: Number(process.env.PORT || 3000),
  openAiApiKey: process.env.OPENAI_API_KEY || "",
  openAiModel: process.env.OPENAI_MODEL || "gpt-4o-mini",
  openAiEmbeddingModel: process.env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small",
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || "",
  telegramChatId: process.env.TELEGRAM_CHAT_ID || "",
  telegramChatBotToken: process.env.TELEGRAM_CHAT_BOT_TOKEN || "",
  allowedOrigins: (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
  googleSheetsSpreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID || "",
  googleSheetsSheetName: process.env.GOOGLE_SHEETS_SHEET_NAME || "Лист1",
  googleServiceAccountEmail: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "",
  googleServiceAccountPrivateKey: process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY || "",
  livePriceCheckEnabled: String(process.env.LIVE_PRICE_CHECK_ENABLED || "").trim().toLowerCase() === "true",
  livePriceMaxProducts: Number(process.env.LIVE_PRICE_MAX_PRODUCTS || 5),
  livePriceTimeoutMs: Number(process.env.LIVE_PRICE_TIMEOUT_MS || 9000),
  livePriceCacheTtlMs: Number(process.env.LIVE_PRICE_CACHE_TTL_MS || 60 * 60 * 1000),
  followUpEnabled: String(process.env.FOLLOW_UP_ENABLED || "false").trim().toLowerCase() === "true",
  leadsApiToken: process.env.LEADS_API_TOKEN || "",
  tildaWebhookToken: process.env.TILDA_WEBHOOK_TOKEN || "",
  allowPublicLeadWrite: String(process.env.ALLOW_PUBLIC_LEAD_WRITE || "").trim().toLowerCase() === "true",
  company: {
    name: process.env.COMPANY_NAME || "Leather Store",
    city: process.env.COMPANY_CITY || "Москва",
    phone: process.env.COMPANY_PHONE || "",
    catalogUrl: process.env.COMPANY_CATALOG_URL || "",
    delivery: process.env.COMPANY_DELIVERY || "Доставка по России"
  }
};
