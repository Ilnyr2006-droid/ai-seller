import { config } from "./config.ts";
import { fetchWithRetry } from "./fetch-utils.ts";
import type {
  LeadRecord,
  TelegramApiMessageResult,
  TelegramLeadOptions,
  TelegramUser
} from "./chat-types.ts";
import { getManagerGroupChatId } from "./telegram-relay-memory.ts";

function escapeHtml(value: unknown): string {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttribute(value: unknown): string {
  return escapeHtml(value).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export async function sendLeadToTelegram(
  lead: LeadRecord,
  options: TelegramLeadOptions = {}
): Promise<{ result?: TelegramApiMessageResult }> {
  const chatId = await resolveLeadTargetChatId(options);
  const token = resolveTelegramToken();

  if (!token) {
    throw new Error("Telegram bot token is not configured");
  }

  if (!chatId) {
    throw new Error("Telegram target chat id is not configured");
  }

  const clientInstructions = buildClientInstructions(options);
  const lines = [
    "<b>Новая заявка</b>",
    "",
    `<b>ID заявки:</b> ${escapeHtml(lead.id || "Не указан")}`,
    `<b>Имя:</b> ${escapeHtml(lead.name || "Не указано")}`,
    `<b>Телефон:</b> ${escapeHtml(lead.phone || "Не указан")}`,
    `<b>Контакт:</b> ${escapeHtml(lead.contact || "Не указан")}`,
    `<b>Интерес:</b> ${escapeHtml(lead.interest || "Не указан")}`,
    `<b>Источник:</b> ${escapeHtml(lead.source || "Tilda")}`
  ];

  if (lead.notes) {
    lines.push(`<b>Комментарий:</b> ${escapeHtml(lead.notes)}`);
  }

  const telegramProfileLink = buildTelegramProfileLink(options.telegramUser);

  if (telegramProfileLink) {
    lines.push(`<b>Telegram:</b> ${telegramProfileLink}`);
  }

  if (clientInstructions) {
    lines.push("");
    lines.push(clientInstructions);
  }

  const response = await fetchWithRetry(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      chat_id: chatId,
      text: lines.join("\n"),
      parse_mode: "HTML"
    }),
    timeoutMs: 10_000,
    retries: 2,
    retryDelayMs: 500
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Telegram API error ${response.status}: ${errorText}`);
  }

  return (await response.json()) as { result?: TelegramApiMessageResult };
}

function buildClientInstructions(options: TelegramLeadOptions): string {
  const clientChatId = String(options?.clientChatId || "").trim();

  if (!clientChatId) {
    return "";
  }

  const telegramProfileLink = buildTelegramProfileLink(options.telegramUser);

  return [
    "<b>Работа с клиентом через бота:</b>",
    "- ответьте на эту заявку обычным текстом, и бот отправит его клиенту;",
    `- также можно написать <code>клиенту: Уточните, пожалуйста, цвет</code>;`,
    "- ответьте на это сообщение вопросом со знаком <code>?</code>, и бот кратко ответит по диалогу клиента;",
    telegramProfileLink
      ? `<b>Telegram клиента:</b> ${telegramProfileLink}, ${escapeHtml(`chat_id=${clientChatId}`)}`
      : `<b>Чат клиента:</b> ${escapeHtml(`chat_id=${clientChatId}`)}`
  ].join("\n");
}

export function buildTelegramProfileLink(telegramUser?: TelegramUser | null): string {
  const username = String(telegramUser?.username || "").trim().replace(/^@/, "");
  const userId = String(telegramUser?.id || "").trim();

  if (username) {
    const url = `https://t.me/${username}`;
    return `<a href="${escapeHtmlAttribute(url)}">@${escapeHtml(username)}</a>`;
  }

  if (userId) {
    const url = `tg://user?id=${userId}`;
    return `<a href="${escapeHtmlAttribute(url)}">Профиль клиента</a>`;
  }

  return "";
}

function resolveTelegramToken(): string {
  return String(config.telegramChatBotToken || config.telegramBotToken || "").trim();
}

async function resolveLeadTargetChatId(options: TelegramLeadOptions = {}): Promise<string> {
  const forbiddenChatIds = new Set(
    [options?.clientChatId, ...(Array.isArray(options?.forbiddenChatIds) ? options.forbiddenChatIds : [])]
      .map((value) => String(value || "").trim())
      .filter(Boolean)
  );
  const explicitTargetChatId = String(options?.targetChatId || "").trim();

  if (explicitTargetChatId && !forbiddenChatIds.has(explicitTargetChatId)) {
    return explicitTargetChatId;
  }

  const rememberedGroupChatId = await getManagerGroupChatId();

  if (rememberedGroupChatId && !forbiddenChatIds.has(rememberedGroupChatId)) {
    return rememberedGroupChatId;
  }

  const configuredChatId = String(config.telegramChatId || "").trim();

  if (configuredChatId && !forbiddenChatIds.has(configuredChatId)) {
    return configuredChatId;
  }

  return "";
}
