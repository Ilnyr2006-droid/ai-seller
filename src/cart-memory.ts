import crypto from "crypto";
import db from "./database-sqlite.ts";
import type { CartItem, ChatCart, ChatOrderHistoryEntry, LeadRecord } from "./chat-types.ts";

export async function getChatCart(chatId: string): Promise<ChatCart> {
  const key = normalizeChatId(chatId);
  const row = key
    ? (db.prepare("SELECT data, updated_at FROM chat_carts WHERE chat_id = ?").get(key) as any)
    : null;
  const parsed = parseCartData(row?.data);

  return {
    chatId: key,
    items: parsed.items,
    updatedAt: String(row?.updated_at || "").trim() || undefined
  };
}

export async function upsertCartItem(chatId: string, item: Partial<CartItem>): Promise<ChatCart> {
  const key = normalizeChatId(chatId);

  if (!key) {
    throw new Error("chatId is required");
  }

  const cart = await getChatCart(key);
  const now = new Date().toISOString();
  const productName = String(item.productName || "").trim();

  if (!productName) {
    return cart;
  }

  const existing = cart.items.find((entry) => normalize(entry.productName) === normalize(productName));

  if (existing) {
    existing.quantity = String(item.quantity || existing.quantity || "").trim();
    existing.unitPriceValue = normalizeNumber(item.unitPriceValue, existing.unitPriceValue ?? null);
    existing.unitPriceLabel = String(item.unitPriceLabel || existing.unitPriceLabel || "").trim();
    existing.totalPriceValue = normalizeNumber(item.totalPriceValue, existing.totalPriceValue ?? null);
    existing.totalPriceLabel = String(item.totalPriceLabel || existing.totalPriceLabel || "").trim();
    existing.updatedAt = now;
  } else {
    cart.items.push({
      id: crypto.randomUUID(),
      productName,
      quantity: String(item.quantity || "").trim(),
      unitPriceValue: normalizeNumber(item.unitPriceValue, null),
      unitPriceLabel: String(item.unitPriceLabel || "").trim(),
      totalPriceValue: normalizeNumber(item.totalPriceValue, null),
      totalPriceLabel: String(item.totalPriceLabel || "").trim(),
      createdAt: now,
      updatedAt: now
    });
  }

  await saveCart(key, cart.items);
  return getChatCart(key);
}

export async function removeCartItem(chatId: string, selector: string | number): Promise<ChatCart> {
  const key = normalizeChatId(chatId);

  if (!key) {
    throw new Error("chatId is required");
  }

  const cart = await getChatCart(key);
  const index = resolveCartItemIndex(cart.items, selector);

  if (index >= 0) {
    cart.items.splice(index, 1);
    await saveCart(key, cart.items);
  }

  return getChatCart(key);
}

export async function clearChatCart(chatId: string): Promise<boolean> {
  const key = normalizeChatId(chatId);

  if (!key) {
    return false;
  }

  const result = db.prepare("DELETE FROM chat_carts WHERE chat_id = ?").run(key);
  return result.changes > 0;
}

export async function saveOrderHistoryEntry({
  chatId,
  lead,
  items
}: {
  chatId: string;
  lead: LeadRecord;
  items: CartItem[];
}): Promise<ChatOrderHistoryEntry> {
  const now = new Date().toISOString();
  const entry: ChatOrderHistoryEntry = {
    id: crypto.randomUUID(),
    chatId: normalizeChatId(chatId),
    leadId: String(lead.id || "").trim(),
    createdAt: now,
    items: Array.isArray(items) ? items : [],
    leadSnapshot: lead
  };

  db.prepare(
    `INSERT INTO chat_order_history (id, chat_id, lead_id, created_at, data) VALUES (?, ?, ?, ?, ?)`
  ).run(entry.id, entry.chatId, entry.leadId || null, entry.createdAt, JSON.stringify(entry));

  return entry;
}

export async function getChatOrderHistory(chatId: string, limit = 10): Promise<ChatOrderHistoryEntry[]> {
  const key = normalizeChatId(chatId);
  const rows = db
    .prepare("SELECT data FROM chat_order_history WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(key, Math.max(1, Math.min(Number(limit) || 10, 50))) as Array<{ data?: string }>;

  return rows.map((row) => parseHistoryEntry(row.data)).filter(Boolean) as ChatOrderHistoryEntry[];
}

function resolveCartItemIndex(items: CartItem[], selector: string | number): number {
  if (typeof selector === "number" && Number.isInteger(selector)) {
    const byNumber = selector - 1;
    return byNumber >= 0 && byNumber < items.length ? byNumber : -1;
  }

  const normalizedSelector = normalize(String(selector || ""));
  const numberMatch = normalizedSelector.match(/\d+/);

  if (numberMatch) {
    const byNumber = Number(numberMatch[0]) - 1;
    if (byNumber >= 0 && byNumber < items.length) {
      return byNumber;
    }
  }

  return items.findIndex((item) => normalize(item.productName).includes(normalizedSelector));
}

function saveCart(chatId: string, items: CartItem[]): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO chat_carts (chat_id, updated_at, data)
     VALUES (?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data`
  ).run(chatId, now, JSON.stringify({ items }));
}

function parseCartData(raw: unknown): { items: CartItem[] } {
  try {
    const parsed = JSON.parse(String(raw || "{}"));
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    return {
      items: items
        .map((item: any) => ({
          id: String(item?.id || crypto.randomUUID()),
          productName: String(item?.productName || "").trim(),
          quantity: String(item?.quantity || "").trim(),
          unitPriceValue: normalizeNumber(item?.unitPriceValue, null),
          unitPriceLabel: String(item?.unitPriceLabel || "").trim(),
          totalPriceValue: normalizeNumber(item?.totalPriceValue, null),
          totalPriceLabel: String(item?.totalPriceLabel || "").trim(),
          createdAt: String(item?.createdAt || "").trim() || undefined,
          updatedAt: String(item?.updatedAt || "").trim() || undefined
        }))
        .filter((item: CartItem) => item.productName)
    };
  } catch {
    return { items: [] };
  }
}

function parseHistoryEntry(raw: unknown): ChatOrderHistoryEntry | null {
  try {
    const parsed = JSON.parse(String(raw || "{}"));

    if (!parsed?.id || !parsed?.chatId) {
      return null;
    }

    return parsed as ChatOrderHistoryEntry;
  } catch {
    return null;
  }
}

function normalizeChatId(value: string): string {
  return String(value || "").trim();
}

function normalize(value: string): string {
  return String(value || "").trim().toLowerCase().replace(/ё/g, "е");
}

function normalizeNumber(value: unknown, fallback: number | null): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
