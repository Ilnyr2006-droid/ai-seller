import test from "node:test";
import assert from "node:assert/strict";

import { isWeeklyFollowUpDue } from "../src/chat-memory.ts";
import { parseQuantityValue } from "../src/order-service.ts";
import { processChatMessages } from "../src/chat-service.ts";
import { getCatalog } from "../src/database.ts";
import { maskPhoneForLog } from "../src/message-classification-log.ts";
import { clearClassifyUserIntentCache, classifyUserIntent } from "../src/openai.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import {
  buildTelegramProductCaption,
  isManagerConnectionRequest,
  resolveTelegramMessageDecisionWithMeta
} from "../src/telegram-bot.ts";

const catalog = await getCatalog();

function getProductPhoto(name, color) {
  const product = catalog.products.find((item) => {
    if (item?.name !== name) {
      return false;
    }

    if (!color) {
      return true;
    }

    return Array.isArray(item?.colors) && item.colors.includes(color);
  });

  assert.ok(product, `Product not found in catalog: ${name} ${color || ""}`.trim());
  assert.ok(product.photo, `Product has no photo: ${name} ${color || ""}`.trim());
  return product.photo;
}

function buildJacketRecommendationReply() {
  return [
    "Для изготовления куртки я могу предложить следующие варианты кожи:",
    "",
    "1. **Soft White-Black**:",
    " - Цвет: Черный",
    "",
    "2. **Zberba black**:",
    " - Цвет: Черный",
    "",
    "3. **Zberba Burgundy**:",
    " - Цвет: Бордовый"
  ].join("\n");
}

function buildBagRecommendationReply() {
  return [
    "Для изготовления сумки я могу предложить следующие варианты кожи:",
    "",
    "1. **Обувная кожа**:",
    " - Цвет: Коричневый",
    "",
    "2. **Обувная кожа**:",
    " - Цвет: Красный"
  ].join("\n");
}

async function withMockedSellerReply(reply, run) {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async () =>
    ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: reply
            }
          }
        ]
      })
    }) as Response) as typeof globalThis.fetch;

  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("sends all photos from the previous recommendation list", async () => {
  const result = await withMockedSellerReply("Ниже отправляю фото.", () =>
    processChatMessages({
      messages: [
        { role: "assistant", content: buildJacketRecommendationReply() },
        { role: "user", content: "пришли фотки" }
      ]
    })
  );

  assert.deepEqual(
    result.attachments.map((item) => item.url),
    [
      getProductPhoto("Soft White-Black", "Черный"),
      getProductPhoto("Zberba black", "Черный"),
      getProductPhoto("Zberba Burgundy", "Бордовый")
    ]
  );
});

test("treats 'все из списка' as a follow-up to the last photo request", async () => {
  const result = await withMockedSellerReply("Ниже отправляю фото.", () =>
    processChatMessages({
      messages: [
        { role: "assistant", content: buildJacketRecommendationReply() },
        { role: "user", content: "пришли фотки" },
        {
          role: "assistant",
          content: "Пожалуйста, уточните, какой именно вариант кожи вас интересует."
        },
        { role: "user", content: "все из списка" }
      ]
    })
  );

  assert.deepEqual(
    result.attachments.map((item) => item.url),
    [
      getProductPhoto("Soft White-Black", "Черный"),
      getProductPhoto("Zberba black", "Черный"),
      getProductPhoto("Zberba Burgundy", "Бордовый")
    ]
  );
});

test("returns the requested numbered option from the previous list", async () => {
  const result = await withMockedSellerReply("Ниже отправляю фото.", () =>
    processChatMessages({
      messages: [
        { role: "assistant", content: buildBagRecommendationReply() },
        { role: "user", content: "пришлите пожалуйста фотку 2 варианта" }
      ]
    })
  );

  assert.deepEqual(result.attachments.map((item) => item.url), [
    getProductPhoto("Обувная кожа", "Красный")
  ]);
});

test("returns the remaining option for 'другого варианта'", async () => {
  const result = await withMockedSellerReply("Ниже отправляю фото.", () =>
    processChatMessages({
      messages: [
        { role: "assistant", content: buildBagRecommendationReply() },
        { role: "user", content: "пришлите пожалуйста фотку 2 варианта" },
        { role: "assistant", content: "Ниже отправляю фото." },
        { role: "user", content: "а фотку другого варианта можно?" }
      ]
    })
  );

  assert.deepEqual(result.attachments.map((item) => item.url), [
    getProductPhoto("Обувная кожа", "Коричневый")
  ]);
});

test("matches the exact color when products share the same name", async () => {
  const result = await withMockedSellerReply("Ниже отправляю фото.", () =>
    processChatMessages({
      messages: [{ role: "user", content: "пришли фото Обувная кожа, коричневая" }]
    })
  );

  assert.deepEqual(result.attachments.map((item) => item.url), [
    getProductPhoto("Обувная кожа", "Коричневый")
  ]);
  assert.equal(result.attachments[0]?.price, "от ~284 руб. / фут2");
  assert.deepEqual(result.attachments[0]?.colors, ["Коричневый"]);
});

test("sanitizes refusal text when attachments are available", async () => {
  const result = await withMockedSellerReply(
    "К сожалению, я не могу прислать фотографии. Сейчас пришлю фото, пожалуйста, подождите.",
    () =>
      processChatMessages({
        messages: [
          { role: "assistant", content: buildJacketRecommendationReply() },
          { role: "user", content: "пришли фотки" }
        ]
      })
  );

  assert.equal(result.reply, "Ниже отправляю фото.");
  assert.equal(result.attachments.length, 3);
});

test("parses quantity values from free-form order text", () => {
  assert.equal(parseQuantityValue("нужно 2.5 м2"), 2.5);
  assert.equal(parseQuantityValue("3 штуки"), 3);
  assert.equal(parseQuantityValue("пока не знаю"), null);
});

test("detects when weekly follow-up is due", () => {
  const now = Date.parse("2026-04-16T12:00:00.000Z");

  assert.equal(
    isWeeklyFollowUpDue("2026-04-07T10:00:00.000Z", "", now),
    true
  );
  assert.equal(
    isWeeklyFollowUpDue("2026-04-12T10:00:00.000Z", "", now),
    false
  );
  assert.equal(
    isWeeklyFollowUpDue("2026-04-07T10:00:00.000Z", "2026-04-08T10:00:00.000Z", now),
    false
  );
  assert.equal(
    isWeeklyFollowUpDue("2026-04-07T10:00:00.000Z", "2026-04-10T10:00:00.000Z", now),
    false
  );
});

test("builds telegram product card caption with price and parameters", () => {
  const caption = buildTelegramProductCaption({
    type: "image",
    url: "https://example.com/photo.jpg",
    name: "Обувная кожа",
    price: "от ~284 руб. / фут2",
    category: "Обувная",
    colors: ["Коричневый"],
    applications: ["Галантерейная"],
    thickness: "1.1 мм",
    materialType: "Овчина",
    stock: "уточнять у менеджера"
  });

  assert.ok(/Обувная кожа/.test(caption));
  assert.ok(/Цена: от ~284 руб\. \/ фут2/.test(caption));
  assert.ok(/Цвет: Коричневый/.test(caption));
  assert.ok(/Назначение: Галантерейная/.test(caption));
  assert.ok(!/Если хотите, посчитаю полную стоимость/.test(caption));
});

test("detects requests to connect with a manager", () => {
  assert.equal(isManagerConnectionRequest("соедините меня с менеджером"), true);
  assert.equal(isManagerConnectionRequest("позовите живого человека"), true);
  assert.equal(isManagerConnectionRequest("какая у вас доставка?"), false);
});

async function withMockedIntentDecision(content, run) {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async () =>
    ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify(content)
            }
          }
        ]
      })
    }) as Response) as typeof globalThis.fetch;

  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("classifies Telegram manager requests with confidence", async () => {
  const result = await withMockedIntentDecision(
    {
      intent: "manager_request",
      confidence: 0.91,
      reason: "client asks for a human manager",
      entities: { products: [], quantity: "", name: "", contact: "", question: "" },
      nextAction: "send_to_manager"
    },
    () =>
      classifyUserIntent({
        text: "можно связаться с менеджером?",
        recentMessages: []
      })
  );

  assert.equal(result.intent, "manager_request");
  assert.equal(result.confidence, 0.91);
  assert.equal(result.nextAction, "send_to_manager");
});

test("classifies product selection as catalog help, not order start", async () => {
  const result = await withMockedIntentDecision(
    {
      intent: "product_selection",
      confidence: 0.88,
      reason: "client asks to select black leather before choosing exact product",
      entities: { products: [], quantity: "", name: "", contact: "", question: "подбери черную кожу" },
      nextAction: "show_products"
    },
    () =>
      classifyUserIntent({
        text: "хочу заказать черную кожу, подбери",
        recentMessages: []
      })
  );

  assert.equal(result.intent, "product_selection");
  assert.equal(result.nextAction, "show_products");
});

test("classifies exact product order as order start", async () => {
  const result = await withMockedIntentDecision(
    {
      intent: "order_start",
      confidence: 0.9,
      reason: "client selected exact product",
      entities: { products: ["Zberba Burgundy"], quantity: "", name: "", contact: "", question: "" },
      nextAction: "start_order"
    },
    () =>
      classifyUserIntent({
        text: "хочу заказать Zberba Burgundy",
        recentMessages: []
      })
  );

  assert.equal(result.intent, "order_start");
  assert.equal(result.nextAction, "start_order");
  assert.deepEqual(result.entities.products, ["Zberba Burgundy"]);
});

test("classifies reply-card product question with selected product context", async () => {
  const result = await withMockedIntentDecision(
    {
      intent: "product_question",
      confidence: 0.86,
      reason: "client asks about the replied product card",
      entities: { products: ["Split Black"], quantity: "", name: "", contact: "", question: "что это за кожа" },
      nextAction: "answer"
    },
    () =>
      classifyUserIntent({
        text: "что это за кожа?",
        replyToMessageText: [
          "Split Black Цена: от ~405 руб. / фут2",
          "Цвет: Черный",
          "Толщина: 0.8-0.9 мм",
          "Сырье: Овчина"
        ].join("\n"),
        recentMessages: []
      })
  );

  assert.equal(result.intent, "product_question");
  assert.deepEqual(result.entities.products, ["Split Black"]);
});

test("uses reply product card as primary source in seller prompt", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const rawBody = init?.body ? String(init.body) : "";
    let body = null;

    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      body = rawBody;
    }

    calls.push({ url, body });

    if (url.includes("/v1/embeddings")) {
      return {
        ok: true,
        json: async () => ({ data: [{ embedding: [0.1, 0.2, 0.3] }] })
      };
    }

    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "Split Black — черная одежная кожа толщиной 0.8-0.9 мм." } }]
      })
    };
  }) as typeof globalThis.fetch;

  try {
    const result = await processChatMessages({
      messages: [{ role: "user", content: "что это за кожа?" }],
      replyToMessageText: [
        "Split Black Цена: от ~405 руб. / фут2",
        "Категория: Одежная / Винтажная",
        "Цвет: Черный",
        "Толщина: 0.8-0.9 мм",
        "Сырье: Овчина"
      ].join("\n"),
      replyProductContext: {
        rawText: "Split Black Цена: от ~405 руб. / фут2\nЦвет: Черный\nТолщина: 0.8-0.9 мм",
        name: "Split Black",
        price: "от ~405 руб. / фут2",
        category: "Одежная / Винтажная",
        color: "Черный",
        application: "Одежная",
        thickness: "0.8-0.9 мм",
        materialType: "Овчина"
      }
    });

    const chatCall = calls.find((call) => call.url.includes("/v1/chat/completions"));
    const promptText = JSON.stringify(chatCall?.body?.messages || []);
    assert.match(result.reply, /Split Black/);
    assert.match(promptText, /PRIMARY SOURCE/);
    assert.match(promptText, /Split Black/);
    assert.match(promptText, /Не подменяй выбранный товар/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("masks phone numbers in classification logs", () => {
  assert.equal(maskPhoneForLog("89968288405"), "8996****405");
});

test("classifyUserIntent reuses in-memory cache for identical input", async () => {
  clearClassifyUserIntentCache();
  const originalFetch = globalThis.fetch;
  let completionCalls = 0;

  globalThis.fetch = (async (input) => {
    const url = String(input);

    if (url.includes("/v1/chat/completions")) {
      completionCalls += 1;
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: "product_question",
                  confidence: 0.91,
                  reason: "cached test",
                  entities: { products: ["Split Black"], quantity: "", name: "", contact: "", question: "что это за кожа?" },
                  nextAction: "answer"
                })
              }
            }
          ]
        })
      } as Response;
    }

    throw new Error(`unexpected fetch url: ${url}`);
  }) as typeof globalThis.fetch;

  try {
    const first = await classifyUserIntent({ text: "что это за кожа?" });
    const second = await classifyUserIntent({ text: "что это за кожа?" });

    assert.equal(completionCalls, 1);
    assert.equal(first.intent, "product_question");
    assert.equal(second.intent, "product_question");
  } finally {
    globalThis.fetch = originalFetch;
    clearClassifyUserIntentCache();
  }
});

test("classifyUserIntent expires cache after TTL", async () => {
  clearClassifyUserIntentCache();
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let completionCalls = 0;
  let now = 1_000_000;

  (Date as any).now = () => now;
  globalThis.fetch = (async (input) => {
    const url = String(input);

    if (url.includes("/v1/chat/completions")) {
      completionCalls += 1;
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: "greeting",
                  confidence: 0.8,
                  reason: "ttl test",
                  entities: { products: [], quantity: "", name: "", contact: "", question: "" },
                  nextAction: "answer"
                })
              }
            }
          ]
        })
      } as Response;
    }

    throw new Error(`unexpected fetch url: ${url}`);
  }) as typeof globalThis.fetch;

  try {
    await classifyUserIntent({ text: "привет" });
    now += 5 * 60 * 1000 + 1;
    await classifyUserIntent({ text: "привет" });

    assert.equal(completionCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    (Date as any).now = originalNow;
    clearClassifyUserIntentCache();
  }
});

test("classifier errors trigger fallback metadata and heuristic recovery", async () => {
  const result = await resolveTelegramMessageDecisionWithMeta({
    text: "можно связаться с менеджером",
    classifier: async () =>
      ({
        intent: "unknown",
        confidence: 0,
        reason: "classifier_bad_json",
        nextAction: "answer",
        entities: { products: [], quantity: "", name: "", contact: "", question: "" }
      }) as any
  });

  assert.equal(result.classifierError, true);
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.errorType, "parse_error");
  assert.equal(result.decision.intent, "manager_request");
  assert.equal(result.decision.nextAction, "send_to_manager");
});

test("system prompt guides bag consultations away from generic eco-leather theory", () => {
  const prompt = buildSystemPrompt(
    {
      name: "Test Company",
      city: "Moscow",
      delivery: "По РФ"
    },
    ""
  );

  assert.ok(/не начинай ответ с общей теории вроде "натуральная кожа или экокожа"/.test(prompt));
  assert.ok(/не предлагай экокожу, искусственную кожу или другие типы материалов, если их нет/.test(prompt));
  assert.ok(/если запрос про сумку, рюкзак, кошелек или другую галантерею, по умолчанию ориентируй клиента на галантерейную кожу/.test(prompt));
});

test("classifyUserIntent cache key includes structured reply product context", async () => {
  const { buildClassifyUserIntentCacheKey } = await import("../src/openai.ts");
  const base = {
    text: "что это за кожа?",
    replyToMessageText: "Цена: от 405 руб. / фут2"
  };

  const splitKey = buildClassifyUserIntentCacheKey({
    ...base,
    replyProductContext: {
      rawText: base.replyToMessageText,
      name: "Split Black",
      color: "Черный"
    }
  });
  const zberbaKey = buildClassifyUserIntentCacheKey({
    ...base,
    replyProductContext: {
      rawText: base.replyToMessageText,
      name: "Zberba black",
      color: "Черный"
    }
  });

  assert.notEqual(splitKey, zberbaKey);
});

test("chat memory keeps rolling summary when trimming long history", async () => {
  const { clearChatMessages, getChatMessages, saveChatMessages } = await import("../src/chat-memory.ts");
  const chatId = `summary-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const messages = Array.from({ length: 55 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: index < 10 ? `клиент спрашивал про заказ кожи номер ${index}` : `обычное сообщение ${index}`
  }));

  await clearChatMessages(chatId);
  const saved = await saveChatMessages(chatId, messages);
  const loaded = await getChatMessages(chatId);

  assert.ok(saved.length <= 41);
  assert.ok(loaded[0]?.content.includes("Краткая память предыдущего диалога"));
  assert.ok(loaded[0]?.content.includes("заказ кожи"));
  await clearChatMessages(chatId);
});
