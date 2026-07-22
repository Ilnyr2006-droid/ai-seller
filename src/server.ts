import cors from "cors";
import express from "express";
import { clearChatMessages } from "./chat-memory.ts";
import { processChatMessages } from "./chat-service.ts";
import type { LeadRecord } from "./chat-types.ts";
import { config } from "./config.ts";
import { getCatalog, getLeads, searchCatalog } from "./database.ts";
import { persistLead } from "./lead-service.ts";
import { startTelegramSellerBot } from "./telegram-bot.ts";
import { sendLeadToTelegram } from "./telegram.ts";

type RequestPayload = Record<string, unknown> | null | undefined;

type ErrorWithMessage = Error & {
  code?: string;
};

const app = express();

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) {
        return callback(null, true);
      }

      if (config.allowedOrigins.length === 0) {
        return callback(isTrustedLocalOrigin(origin) ? null : new Error("CORS blocked"), isTrustedLocalOrigin(origin));
      }

      const isAllowed = config.allowedOrigins.some((allowedOrigin) => {
        if (allowedOrigin.includes("*")) {
          const regex = new RegExp(
            `^${allowedOrigin.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*")}$`
          );
          return regex.test(origin);
        }

        return allowedOrigin === origin;
      });

      return callback(isAllowed ? null : new Error("CORS blocked"), isAllowed);
    }
  })
);

app.get("/health", (_req, res) => {
  res.json({ ok: true, model: config.openAiModel });
});

app.post("/api/chat", async (req, res) => {
  try {
    const body = readPayload(req.body);
    const result = await processChatMessages({
      chatId: readString(body?.chatId),
      messages: Array.isArray(body?.messages) ? body.messages : []
    });

    res.json({
      reply: result.reply,
      attachments: result.attachments,
      chatId: result.chatId
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    if (message === "messages is empty") {
      return res.status(400).json({ error: "messages is empty" });
    }

    console.error("[chat]", error);
    res.status(500).json({ error: "Не удалось получить ответ от ИИ." });
  }
});

app.post("/api/chat/reset", async (req, res) => {
  try {
    const body = readPayload(req.body);
    const chatId = readString(body?.chatId).trim();

    if (!chatId) {
      return res.status(400).json({ error: "chatId is required" });
    }

    await clearChatMessages(chatId);
    res.json({ ok: true, chatId });
  } catch (error) {
    console.error("[chat-reset]", error);
    res.status(500).json({ error: "Не удалось очистить память чата." });
  }
});

app.post("/api/lead", requireLeadWriteAuth, async (req, res) => {
  try {
    const lead = normalizeLead(req.body, "Tilda");

    if (!lead.phone && !lead.contact) {
      return res.status(400).json({ error: "Нужен телефон или другой контакт." });
    }

    const storedLead = await persistLead(lead);
    await sendLeadToTelegram(storedLead);
    res.json({ ok: true });
  } catch (error) {
    console.error("[lead]", error);
    res.status(500).json({ error: "Не удалось отправить заявку." });
  }
});

app.post("/api/tilda/lead", requireTildaLeadAuth, async (req, res) => {
  try {
    const body = readPayload(req.body);
    const lead = normalizeLead(
      {
        name: body?.name || body?.Name,
        phone: body?.phone || body?.Phone,
        contact: body?.contact || body?.telegram || body?.email || body?.Email,
        interest:
          body?.interest || body?.product || body?.message || body?.Comment || body?.textarea,
        notes: body?.notes || body?.formid || body?.formname
      },
      "Tilda form"
    );

    if (!lead.phone && !lead.contact) {
      return res.status(400).json({ error: "Нужен телефон или другой контакт." });
    }

    const storedLead = await persistLead(lead);
    await sendLeadToTelegram(storedLead);
    res.status(200).send("ok");
  } catch (error) {
    console.error("[tilda-lead]", error);
    res.status(500).send("error");
  }
});

app.get("/api/leads", requireLeadsReadAuth, async (_req, res) => {
  try {
    const leads = await getLeads();
    res.json({ leads });
  } catch (error) {
    console.error("[leads]", error);
    res.status(500).json({ error: "Не удалось загрузить заявки." });
  }
});

app.get("/api/catalog", async (req, res) => {
  try {
    const query = readString(req.query?.q).trim();
    const limit = Number(readString(req.query?.limit).trim()) || undefined;
    const catalog = query ? await searchCatalog(query, limit) : await getCatalog();
    res.json(catalog);
  } catch (error) {
    console.error("[catalog]", error);
    res.status(500).json({ error: "Не удалось загрузить каталог." });
  }
});

app.use((error: ErrorWithMessage, _req, res, _next) => {
  if (error?.message === "CORS blocked") {
    return res.status(403).json({ error: "Origin not allowed" });
  }

  console.error("[server]", error);
  return res.status(500).json({ error: "Internal server error" });
});

let stopTelegramBot: (() => void) | null = null;

const server = app.listen(config.port, () => {
  console.log(`AI seller backend is running on port ${config.port}`);
  stopTelegramBot = startTelegramSellerBot();
});

process.once("SIGINT", () => gracefulShutdown("SIGINT"));
process.once("SIGTERM", () => gracefulShutdown("SIGTERM"));

function gracefulShutdown(signal: string): void {
  console.log(`[server] ${signal} received, shutting down gracefully`);
  stopTelegramBot?.();

  server.close((error?: Error) => {
    if (error) {
      console.error("[server] Graceful shutdown failed", error);
      process.exit(1);
    }

    process.exit(0);
  });

  setTimeout(() => {
    console.error("[server] Graceful shutdown timeout, forcing exit");
    process.exit(1);
  }, 10_000).unref();
}

server.on("error", (error: ErrorWithMessage) => {
  if (error?.code === "EADDRINUSE") {
    console.error(
      `[server] Port ${config.port} is already in use. Stop the existing process or set PORT to a different value.`
    );
    process.exit(1);
  }

  console.error("[server]", error);
  process.exit(1);
});

function normalizeLead(payload: unknown, source: string): LeadRecord {
  const body = readPayload(payload);

  return {
    name: readString(body?.name),
    phone: readString(body?.phone),
    contact: readString(body?.contact),
    interest: readString(body?.interest),
    notes: readString(body?.notes),
    transcript: readString(body?.transcript),
    source: readString(body?.source || source)
  };
}

function readPayload(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  return {};
}

function readString(value: unknown): string {
  return String(value || "").trim();
}

function readBearerToken(req: { headers?: Record<string, unknown> }): string {
  const authHeader = String(req?.headers?.authorization || "").trim();
  if (!authHeader.toLowerCase().startsWith("bearer ")) {
    return "";
  }
  return authHeader.slice(7).trim();
}

function readHeaderToken(req: { headers?: Record<string, unknown> }, headerName: string): string {
  return String(req?.headers?.[headerName.toLowerCase()] || "").trim();
}

function isTrustedLocalOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function requireLeadsReadAuth(req: any, res: any, next: any) {
  const token = String(config.leadsApiToken || "").trim();
  if (!token) {
    return res.status(503).json({ error: "LEADS_API_TOKEN is not configured" });
  }

  const supplied = readBearerToken(req) || readHeaderToken(req, "x-api-key");
  if (supplied !== token) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  return next();
}

function requireLeadWriteAuth(req: any, res: any, next: any) {
  if (config.allowPublicLeadWrite) {
    return next();
  }

  const token = String(config.leadsApiToken || "").trim();
  if (!token) {
    return res.status(503).json({ error: "LEADS_API_TOKEN is not configured" });
  }

  const supplied = readBearerToken(req) || readHeaderToken(req, "x-api-key");
  if (supplied !== token) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  return next();
}

function requireTildaLeadAuth(req: any, res: any, next: any) {
  const webhookToken = String(config.tildaWebhookToken || "").trim();
  if (!webhookToken) {
    return requireLeadWriteAuth(req, res, next);
  }

  const supplied =
    readHeaderToken(req, "x-webhook-token") ||
    readHeaderToken(req, "x-tilda-token") ||
    readBearerToken(req);
  if (supplied !== webhookToken) {
    return res.status(401).send("unauthorized");
  }

  return next();
}
