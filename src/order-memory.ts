import db from "./database-sqlite.ts";
import type { OrderSession } from "./chat-types.ts";

type OrderSessionRow = {
  data: string;
  updated_at: string;
};

export async function getOrderSession(chatId: string): Promise<OrderSession | null> {
  const key = normalizeChatId(chatId);

  if (!key) {
    return null;
  }

  const row = db
    .prepare("SELECT data, updated_at FROM order_sessions WHERE chat_id = ?")
    .get(key) as OrderSessionRow | undefined;

  if (!row) {
    return null;
  }

  try {
    const data = JSON.parse(row.data) as unknown;
    return {
      ...normalizeSession(data),
      updatedAt: row.updated_at
    };
  } catch (error) {
    console.error(`Error parsing order session for chat ${key}:`, error);
    return null;
  }
}

export async function saveOrderSession(
  chatId: string,
  session: OrderSession | null | undefined
): Promise<OrderSession | null> {
  const key = normalizeChatId(chatId);

  if (!key || !session || typeof session !== "object") {
    return null;
  }

  const { updatedAt: _updatedAt, ...sessionData } = normalizeSession(session);
  const updatedAt = new Date().toISOString();
  const dataJson = JSON.stringify(sessionData);

  db.prepare(`
    INSERT INTO order_sessions (chat_id, updated_at, data)
    VALUES (?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET
      updated_at = excluded.updated_at,
      data = excluded.data
  `).run(key, updatedAt, dataJson);

  return { ...sessionData, updatedAt };
}

export async function clearOrderSession(chatId: string): Promise<boolean> {
  const key = normalizeChatId(chatId);

  if (!key) {
    return false;
  }

  const result = db.prepare("DELETE FROM order_sessions WHERE chat_id = ?").run(key);
  return result.changes > 0;
}

function normalizeSession(session: unknown): OrderSession {
  const value = session && typeof session === "object" ? (session as Partial<OrderSession>) : {};

  return {
    interest: String(value.interest || "").trim(),
    quantity: String(value.quantity || "").trim(),
    name: String(value.name || "").trim(),
    contact: String(value.contact || "").trim(),
    productName: String(value.productName || "").trim(),
    productNames: Array.isArray(value.productNames)
      ? value.productNames.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    unitPriceValue: normalizeOptionalNumber(value.unitPriceValue),
    unitPriceLabel: String(value.unitPriceLabel || "").trim(),
    totalPriceValue: normalizeOptionalNumber(value.totalPriceValue),
    totalPriceLabel: String(value.totalPriceLabel || "").trim(),
    suggestedAddons: Array.isArray(value.suggestedAddons)
      ? value.suggestedAddons.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 2)
      : [],
    awaitingConfirmation: Boolean(value.awaitingConfirmation),
    awaitingFinalConfirmation: Boolean(value.awaitingFinalConfirmation),
    updatedAt: String(value.updatedAt || "").trim() || undefined
  };
}

function normalizeOptionalNumber(value: unknown): number | null {
  const normalized = Number(value);
  return Number.isFinite(normalized) ? normalized : null;
}

function normalizeChatId(chatId: string): string {
  return String(chatId || "").trim();
}
