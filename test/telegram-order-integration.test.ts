import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

process.env.OPENAI_API_KEY = "test-openai-key";
process.env.OPENAI_MODEL = "gpt-4o-mini";
process.env.GOOGLE_SHEETS_SPREADSHEET_ID = "test-sheet-id";
process.env.GOOGLE_SHEETS_SHEET_NAME = "Лист1";
process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = "orders@example.iam.gserviceaccount.com";
process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
process.env.TELEGRAM_CHAT_BOT_TOKEN = "test-telegram-token";
process.env.TELEGRAM_CHAT_ID = "-1001234567890";
process.env.FOLLOW_UP_ENABLED = "false";

test("product selection intent does not start order flow", async () => {
  const { handleTelegramOrderFlow } = await import("../src/order-service.ts");
  const { clearOrderSession } = await import("../src/order-memory.ts");
  const chatId = `itest-selection-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  await clearOrderSession(chatId);

  const result = await handleTelegramOrderFlow({
    chatId,
    text: "хочу заказать черную кожу, подбери",
    messageDecision: {
      intent: "product_selection",
      confidence: 0.91,
      entities: { question: "подбери черную кожу" },
      nextAction: "show_products",
      reason: "client needs selection before exact order"
    }
  });

  assert.equal(result, null);
});

test("natural Telegram order flow writes to Google Sheets and sends manager message", async () => {
  const fetchCalls: Array<{ url: string; body: any }> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const rawBody = init?.body ? String(init.body) : "";
    let body: any = null;

    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      body = rawBody;
    }

    fetchCalls.push({ url, body });

    if (url.includes("/v1/chat/completions")) {
      return jsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                action: "start_order",
                interest: "Zberba Burgundy",
                reason: "client selected exact product"
              })
            }
          }
        ]
      });
    }

    if (url.includes("oauth2.googleapis.com/token")) {
      return jsonResponse({ access_token: "test-google-access-token", expires_in: 3600 });
    }

    if (url.includes("sheets.googleapis.com")) {
      return jsonResponse({ updates: { updatedRange: "Лист1!A2:N2" } });
    }

    if (url.includes("api.telegram.org") && url.includes("sendMessage")) {
      return jsonResponse({
        ok: true,
        result: {
          message_id: 777,
          chat: { id: body?.chat_id || "-1001234567890" }
        }
      });
    }

    return jsonResponse({ ok: true, result: {} });
  };

  try {
    const { handleTelegramOrderFlow } = await import("../src/order-service.ts");
    const { clearOrderSession } = await import("../src/order-memory.ts");
    const chatId = `itest-order-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    await clearOrderSession(chatId);

    const start = await handleTelegramOrderFlow({
      chatId,
      text: "Zberba Burgundy хочу заказать её",
      telegramUser: { username: "test_client", first_name: "Test" }
    });
    assert.equal(start?.handled, true);
    assert.match(start?.reply || "", /Оформляем заказ/);

    const quantity = await handleTelegramOrderFlow({ chatId, text: "50 футов" });
    assert.equal(quantity?.handled, true);
    assert.match(quantity?.reply || "", /Собрал заказ/);

    const confirm = await handleTelegramOrderFlow({ chatId, text: "подтвердить" });
    assert.equal(confirm?.handled, true);
    assert.match(confirm?.reply || "", /Как к вам обращаться/);

    const name = await handleTelegramOrderFlow({ chatId, text: "Ильнур" });
    assert.equal(name?.handled, true);
    assert.match(name?.reply || "", /Оставьте телефон/);

    const finalSummary = await handleTelegramOrderFlow({
      chatId,
      text: "89968288405",
      telegramUser: { username: "test_client", first_name: "Test" }
    });
    assert.equal(finalSummary?.handled, true);
    assert.match(finalSummary?.reply || "", /Проверьте заказ/);
    assert.match(finalSummary?.reply || "", /подтвердить/);
    assert.equal(fetchCalls.some((call) => call.url.includes("sheets.googleapis.com")), false);
    assert.equal(
      fetchCalls.some((call) => call.url.includes("api.telegram.org") && call.url.includes("sendMessage")),
      false
    );

    const final = await handleTelegramOrderFlow({
      chatId,
      text: "подтвердить",
      telegramUser: { username: "test_client", first_name: "Test" }
    });
    assert.equal(final?.handled, true);
    assert.match(final?.reply || "", /Заказ принят/);

    const sheetsCall = fetchCalls.find((call) => call.url.includes("sheets.googleapis.com"));
    assert.ok(sheetsCall, "Google Sheets append was not called");
    assert.equal(sheetsCall?.body?.values?.[0]?.[7], "Zberba Burgundy");
    assert.match(String(sheetsCall?.body?.values?.[0]?.[11] || ""), /Количество\/детали: 50 футов/);

    const telegramCall = fetchCalls.find((call) => call.url.includes("api.telegram.org") && call.url.includes("sendMessage"));
    assert.ok(telegramCall, "Telegram manager notification was not called");
    assert.notEqual(String(telegramCall?.body?.chat_id), chatId);
    assert.match(String(telegramCall?.body?.text || ""), /Новая заявка/);
    assert.match(String(telegramCall?.body?.text || ""), /Zberba Burgundy/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

test("multi-product order keeps all products, answers delivery, and updates quantity", async () => {
  const fetchCalls: Array<{ url: string; body: any }> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const rawBody = init?.body ? String(init.body) : "";
    let body: any = null;

    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      body = rawBody;
    }

    fetchCalls.push({ url, body });

    if (url.includes("/v1/chat/completions")) {
      const content = JSON.stringify(body?.messages || []);

      if (content.includes("Можно заказать вот первые две")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "start_order", interest: "Eskiltme Bizon Grey, Marocco Grey" }) } }] });
      }

      if (content.includes("По 6 кож каждой")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "set_quantity", quantity: "по 6 кож каждой" }) } }] });
      }

      if (content.includes("А доставка сколько дней")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "ask_question", question: "А доставка сколько дней?" }) } }] });
      }

      if (content.includes("7 кож надо")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "set_quantity", quantity: "7 кож" }) } }] });
      }

      if (content.includes("Пришли заказ")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "confirm_order" }) } }] });
      }

      if (content.includes("Ильнур")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "set_name", name: "Ильнур" }) } }] });
      }

      if (content.includes("89968288405")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "set_contact", contact: "89968288405" }) } }] });
      }

      return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "unknown" }) } }] });
    }

    if (url.includes("oauth2.googleapis.com/token")) {
      return jsonResponse({ access_token: "test-google-access-token", expires_in: 3600 });
    }

    if (url.includes("sheets.googleapis.com")) {
      return jsonResponse({ updates: { updatedRange: "Лист1!A2:N2" } });
    }

    if (url.includes("api.telegram.org") && url.includes("sendMessage")) {
      return jsonResponse({ ok: true, result: { message_id: 888, chat: { id: body?.chat_id || "-1001234567890" } } });
    }

    return jsonResponse({ ok: true, result: {} });
  };

  try {
    const { handleTelegramOrderFlow } = await import("../src/order-service.ts");
    const { clearOrderSession } = await import("../src/order-memory.ts");
    const { clearChatCart } = await import("../src/cart-memory.ts");
    const chatId = `itest-multi-order-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    await clearOrderSession(chatId);
    await clearChatCart(chatId);

    const start = await handleTelegramOrderFlow({ chatId, text: "Можно заказать вот первые две кожи которые ты скинул" });
    assert.match(start?.reply || "", /Eskiltme Bizon Grey, Marocco Grey/);

    const quantity = await handleTelegramOrderFlow({ chatId, text: "По 6 кож каждой" });
    assert.match(quantity?.reply || "", /Eskiltme Bizon Grey/);
    assert.match(quantity?.reply || "", /Marocco Grey/);
    assert.match(quantity?.reply || "", /6 кож/);

    const delivery = await handleTelegramOrderFlow({ chatId, text: "А доставка сколько дней?" });
    assert.match(delivery?.reply || "", /Доставка|срок/i);
    assert.doesNotMatch(delivery?.reply || "", /можно указать количество/i);

    const updatedQuantity = await handleTelegramOrderFlow({ chatId, text: "7 кож надо" });
    assert.match(updatedQuantity?.reply || "", /Eskiltme Bizon Grey/);
    assert.match(updatedQuantity?.reply || "", /Marocco Grey/);
    assert.match(updatedQuantity?.reply || "", /7 кож/);

    const confirm = await handleTelegramOrderFlow({ chatId, text: "Пришли заказ" });
    assert.match(confirm?.reply || "", /Как к вам обращаться/);

    await handleTelegramOrderFlow({ chatId, text: "Ильнур" });
    const finalSummary = await handleTelegramOrderFlow({ chatId, text: "89968288405" });
    assert.match(finalSummary?.reply || "", /Проверьте заказ/);
    assert.equal(fetchCalls.some((call) => call.url.includes("sheets.googleapis.com")), false);

    const final = await handleTelegramOrderFlow({ chatId, text: "подтвердить" });
    assert.match(final?.reply || "", /Заказ принят/);

    const sheetsCall = fetchCalls.find((call) => call.url.includes("sheets.googleapis.com"));
    assert.ok(sheetsCall, "Google Sheets append was not called");
    const rowText = JSON.stringify(sheetsCall?.body?.values?.[0] || []);
    assert.match(rowText, /Eskiltme Bizon Grey/);
    assert.match(rowText, /Marocco Grey/);
    assert.match(rowText, /7 кож/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("order question after final summary does not submit before confirmation", async () => {
  const fetchCalls: Array<{ url: string; body: any }> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const rawBody = init?.body ? String(init.body) : "";
    let body: any = null;

    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      body = rawBody;
    }

    fetchCalls.push({ url, body });

    if (url.includes("/v1/chat/completions")) {
      const content = JSON.stringify(body?.messages || []);

      if (content.includes("Zberba Burgundy хочу заказать")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "start_order", interest: "Zberba Burgundy" }) } }] });
      }

      if (content.includes("Сообщение клиента: подтвердить")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "confirm_order" }) } }] });
      }

      if (content.includes("Сообщение клиента: Ильнур")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "set_name", name: "Ильнур" }) } }] });
      }

      if (content.includes("Сообщение клиента: 89968288405")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "set_contact", contact: "89968288405" }) } }] });
      }

      if (content.includes("Сообщение клиента: 50 футов")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "set_quantity", quantity: "50 футов" }) } }] });
      }

      if (content.includes("Сообщение клиента: а доставка сколько дней")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "ask_question", question: "а доставка сколько дней?" }) } }] });
      }

      return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "unknown" }) } }] });
    }

    if (url.includes("oauth2.googleapis.com/token")) {
      return jsonResponse({ access_token: "test-google-access-token", expires_in: 3600 });
    }

    if (url.includes("sheets.googleapis.com")) {
      return jsonResponse({ updates: { updatedRange: "Лист1!A2:N2" } });
    }

    if (url.includes("api.telegram.org") && url.includes("sendMessage")) {
      return jsonResponse({ ok: true, result: { message_id: 889, chat: { id: body?.chat_id || "-1001234567890" } } });
    }

    return jsonResponse({ ok: true, result: {} });
  };

  try {
    const { handleTelegramOrderFlow } = await import("../src/order-service.ts");
    const { clearOrderSession } = await import("../src/order-memory.ts");
    const chatId = `itest-final-question-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    await clearOrderSession(chatId);
    await handleTelegramOrderFlow({ chatId, text: "Zberba Burgundy хочу заказать" });
    await handleTelegramOrderFlow({ chatId, text: "50 футов" });
    await handleTelegramOrderFlow({ chatId, text: "подтвердить" });
    await handleTelegramOrderFlow({ chatId, text: "Ильнур" });
    const summary = await handleTelegramOrderFlow({ chatId, text: "89968288405" });
    assert.match(summary?.reply || "", /Проверьте заказ/);

    const delivery = await handleTelegramOrderFlow({ chatId, text: "а доставка сколько дней?" });
    assert.match(delivery?.reply || "", /Доставка|срок/i);
    assert.match(delivery?.reply || "", /подтвердить/);
    assert.equal(fetchCalls.some((call) => call.url.includes("sheets.googleapis.com")), false);

    const final = await handleTelegramOrderFlow({ chatId, text: "подтвердить" });
    assert.match(final?.reply || "", /Заказ принят/);
    assert.ok(fetchCalls.some((call) => call.url.includes("sheets.googleapis.com")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("failed manager send keeps order context and reports fallback reply", async () => {
  const fetchCalls: Array<{ url: string; body: any }> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const rawBody = init?.body ? String(init.body) : "";
    let body: any = null;

    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      body = rawBody;
    }

    fetchCalls.push({ url, body });

    if (url.includes("/v1/chat/completions")) {
      const content = JSON.stringify(body?.messages || []);

      if (content.includes("Zberba Burgundy хочу заказать")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "start_order", interest: "Zberba Burgundy" }) } }] });
      }

      if (content.includes("Сообщение клиента: подтвердить")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "confirm_order" }) } }] });
      }

      if (content.includes("Сообщение клиента: Ильнур")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "set_name", name: "Ильнур" }) } }] });
      }

      if (content.includes("Сообщение клиента: 89968288405")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "set_contact", contact: "89968288405" }) } }] });
      }

      if (content.includes("Сообщение клиента: 50 футов")) {
        return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "set_quantity", quantity: "50 футов" }) } }] });
      }

      return jsonResponse({ choices: [{ message: { content: JSON.stringify({ action: "unknown" }) } }] });
    }

    if (url.includes("oauth2.googleapis.com/token")) {
      return jsonResponse({ access_token: "test-google-access-token", expires_in: 3600 });
    }

    if (url.includes("sheets.googleapis.com")) {
      return jsonResponse({ updates: { updatedRange: "Лист1!A2:N2" } });
    }

    if (url.includes("api.telegram.org") && url.includes("sendMessage")) {
      return new Response(JSON.stringify({ ok: false, error_code: 500, description: "manager send failed" }), {
        status: 500,
        headers: { "Content-Type": "application/json" }
      });
    }

    return jsonResponse({ ok: true, result: {} });
  };

  try {
    const { handleTelegramOrderFlow } = await import("../src/order-service.ts");
    const { clearOrderSession, getOrderSession } = await import("../src/order-memory.ts");
    const chatId = `itest-order-fallback-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    await clearOrderSession(chatId);
    await handleTelegramOrderFlow({ chatId, text: "Zberba Burgundy хочу заказать" });
    await handleTelegramOrderFlow({ chatId, text: "50 футов" });
    await handleTelegramOrderFlow({ chatId, text: "подтвердить" });
    await handleTelegramOrderFlow({ chatId, text: "Ильнур" });
    await handleTelegramOrderFlow({ chatId, text: "89968288405" });

    const final = await handleTelegramOrderFlow({ chatId, text: "подтвердить" });
    assert.match(final?.reply || "", /сохранена/i);
    assert.match(final?.reply || "", /не получилось|не удалось/i);

    const session = await getOrderSession(chatId);
    assert.ok(session, "Order session should be preserved after send failure");
    assert.equal(session?.awaitingFinalConfirmation, true);
    assert.ok(fetchCalls.some((call) => call.url.includes("api.telegram.org") && call.url.includes("sendMessage")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cart can remove one selected item without clearing the whole cart", async () => {
  const { clearChatCart, getChatCart, removeCartItem, upsertCartItem } = await import("../src/cart-memory.ts");
  const chatId = `cart-remove-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  await clearChatCart(chatId);
  await upsertCartItem(chatId, { productName: "Split Black", quantity: "2 шкурки" });
  await upsertCartItem(chatId, { productName: "Zberba Burgundy", quantity: "3 шкурки" });
  await removeCartItem(chatId, 1);

  const cart = await getChatCart(chatId);
  assert.deepEqual(cart.items.map((item) => item.productName), ["Zberba Burgundy"]);
  await clearChatCart(chatId);
});
