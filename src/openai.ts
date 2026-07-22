import { config } from "./config.ts";
import { fetchWithRetry } from "./fetch-utils.ts";
import { getKnowledgeContext } from "./database.ts";
import { getLeatherUsageContext } from "./leather-usage.ts";
import { getObsidianKnowledgeContext } from "./obsidian-rag.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type {
  AnswerManagerQuestionInput,
  CatalogProduct,
  ChatMessage,
  ClassifyUserIntentInput,
  ClassifyOrderIntentInput,
  ClassifyOrderStepInput,
  ClassifyTelegramMessageInput,
  GenerateSellerReplyOptions,
  IntentDecision,
  LeadRecord,
  ReplyProductContext,
  OrderIntentDecision,
  OrderStepDecision,
  SellerReplyGenerationResult,
  TelegramMessageDecision
} from "./chat-types.ts";

type KnowledgeContextResult = {
  company?: Record<string, unknown>;
  text?: string;
  topProducts?: CatalogProduct[];
  relevantProducts?: CatalogProduct[];
};

type OpenAiChatCompletionResponse = {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
};

type OpenAiEmbeddingResponse = {
  data?: Array<{
    embedding?: number[];
  }>;
};

type OrderIntentResponse = {
  action?: string;
  interest?: string;
  reason?: string;
};

type OrderStepResponse = {
  action?: string;
  product?: string;
  quantity?: string;
  name?: string;
  contact?: string;
  question?: string;
  reason?: string;
};

type TelegramMessageDecisionResponse = {
  intent?: string;
  confidence?: number;
  reason?: string;
  entities?: {
    products?: unknown;
    quantity?: unknown;
    name?: unknown;
    contact?: unknown;
    question?: unknown;
  };
  nextAction?: string;
};

type IntentCacheEntry = {
  decision: IntentDecision;
  cachedAt: number;
};

const CLASSIFY_USER_INTENT_CACHE_TTL_MS = 5 * 60 * 1000;
const CLASSIFY_USER_INTENT_CACHE_MAX_SIZE = 500;
const classifyUserIntentCache = new Map<string, IntentCacheEntry>();

export async function generateSellerReply(
  messages: ChatMessage[],
  options: GenerateSellerReplyOptions = {}
): Promise<SellerReplyGenerationResult> {
  const replyCardContext = String(options.replyToMessageText || "").trim();
  const replyProductContext = normalizeReplyProductContext(options.replyProductContext, replyCardContext);
  const latestUserMessage =
    [...messages].reverse().find((message) => message.role === "user")?.content || "";
  const structuredReplyContext = formatReplyProductContext(replyProductContext);
  const retrievalQuery = structuredReplyContext
    ? `${latestUserMessage}\n\nВыбранная reply-карточка товара:\n${structuredReplyContext}`
    : latestUserMessage;
  const queryEmbedding = await createEmbedding(retrievalQuery).catch((error: unknown) => {
    console.warn("[embeddings]", error instanceof Error ? error.message : String(error));
    return null;
  });
  const [knowledge, obsidianContext, leatherUsageContext] = await Promise.all([
    getKnowledgeContext(retrievalQuery, { queryEmbedding }) as Promise<KnowledgeContextResult>,
    getObsidianKnowledgeContext(retrievalQuery, { queryEmbedding }).catch((error: unknown) => {
      console.warn("[obsidian-rag]", error instanceof Error ? error.message : String(error));
      return "";
    }),
    getLeatherUsageContext(retrievalQuery).catch((error: unknown) => {
      console.warn("[leather-usage]", error instanceof Error ? error.message : String(error));
      return "";
    })
  ]);
  const replyProduct = buildReplyContextProduct(replyProductContext);
  const mergedKnowledgeText = [
    String(knowledge.text || ""),
    obsidianContext ? `Obsidian knowledge:\n${obsidianContext}` : "",
    structuredReplyContext ? `Reply-карточка товара:\n${structuredReplyContext}` : ""
  ]
    .filter(Boolean)
    .join("\n\n");
  const topProducts = mergeReplyProductWithProducts(replyProduct, knowledge.topProducts);
  const relevantProducts = mergeReplyProductWithProducts(replyProduct, knowledge.relevantProducts);

  const response = await fetchWithRetry("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.openAiApiKey}`
    },
    body: JSON.stringify({
      model: config.openAiModel,
      temperature: 0.5,
      messages: [
        {
          role: "system",
          content: buildSystemPrompt(
            {
              ...config.company,
              ...(knowledge.company || {})
            },
            mergedKnowledgeText,
            {
              topProducts,
              canSendProductPhotos: Boolean(options.canSendProductPhotos),
              hasReplyCardContext: Boolean(structuredReplyContext || replyCardContext)
            }
          )
        },
        ...(structuredReplyContext || replyCardContext
          ? [
              {
                role: "system" as const,
                content: `PRIMARY SOURCE: структурированная reply-карточка товара, на которую ответил клиент:\n${structuredReplyContext || replyCardContext}\nЕсли клиент задает вопрос по этой карточке, используй карточку как главный источник фактов: название, цену, категорию, цвет, назначение, толщину, сырье, тип кожи и наличие. Если каталог или найденные товары конфликтуют с карточкой, отвечай по карточке. Не подменяй выбранный товар похожим товаром из каталога.`
              }
            ]
          : []),
        ...messages
      ]
    }),
    timeoutMs: 15_000,
    retries: 1,
    retryDelayMs: 500
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenAI API error ${response.status}: ${errorText}`);
  }

  const data = (await response.json()) as OpenAiChatCompletionResponse;
  return {
    reply: data.choices?.[0]?.message?.content?.trim() || "Не удалось получить ответ.",
    topProducts,
    relevantProducts
  };
}

export async function classifyUserIntent({
  text,
  replyToMessageText = "",
  replyProductContext = null,
  recentMessages = [],
  orderSession = null
}: ClassifyUserIntentInput): Promise<IntentDecision> {
  const normalizedText = String(text || "").trim();
  const cacheKey = buildClassifyUserIntentCacheKey({
    text: normalizedText,
    replyToMessageText,
    replyProductContext,
    recentMessages,
    orderSession
  });

  pruneClassifyUserIntentCache();

  if (cacheKey) {
    const cached = classifyUserIntentCache.get(cacheKey);

    if (cached && !isClassifyUserIntentCacheExpired(cached)) {
      return cloneIntentDecision(cached.decision);
    }
  }

  if (!normalizedText || !config.openAiApiKey) {
    const decision: IntentDecision = {
      intent: "unknown",
      confidence: 0,
      reason: "empty_or_no_api_key",
      nextAction: "answer",
      entities: {}
    };
    if (cacheKey) {
      setClassifyUserIntentCache(cacheKey, decision);
    }
    return decision;
  }

  const recentContext = (Array.isArray(recentMessages) ? recentMessages : [])
    .slice(-8)
    .map((message) => `${message.role === "assistant" ? "Бот" : "Клиент"}: ${message.content}`)
    .join("\n");
  const replyContext = String(replyToMessageText || "").trim();
  const structuredReplyContext = formatReplyProductContext(normalizeReplyProductContext(replyProductContext, replyContext));
  const orderSessionContext = orderSession
    ? [
        `Товар: ${orderSession.productName || orderSession.interest || ""}`,
        `Товары: ${(orderSession.productNames || []).join(", ")}`,
        `Количество: ${orderSession.quantity || ""}`,
        `Имя: ${orderSession.name || ""}`,
        `Контакт: ${orderSession.contact || ""}`,
        `Ожидает подтверждения количества: ${orderSession.awaitingConfirmation ? "да" : "нет"}`,
        `Ожидает финального подтверждения: ${orderSession.awaitingFinalConfirmation ? "да" : "нет"}`
      ].join("\n")
    : "";

  const response = await fetchWithRetry("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.openAiApiKey}`
    },
    body: JSON.stringify({
      model: config.openAiModel,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: [
            "Ты классифицируешь сообщение клиента Telegram-бота продавца кожи.",
            "Верни только JSON.",
            "Определяй смысл по контексту, а не по отдельным словам.",
            "intent может быть только: product_question, product_selection, order_start, order_update, order_question, manager_request, greeting, off_topic, unknown.",
            "nextAction может быть только: answer, show_products, start_order, update_order, ask_clarifying_question, send_to_manager, ignore.",
            "order_start ставь только если клиент уже выбрал конкретный товар или явно хочет оформить конкретную reply-карточку.",
            "Если клиент просит подобрать, выбрать, узнать цену, наличие, фото или расход кожи, это product_question или product_selection, не order_start.",
            "Фразы вроде 'хочу заказать черную кожу, подбери' — это product_selection, потому что клиент еще не выбрал конкретный товар.",
            "order_update ставь, если есть активная сессия заказа и клиент сообщает количество, имя, контакт или меняет товар.",
            "order_question ставь, если есть активная сессия заказа и клиент задает вопрос про доставку, цену, количество, товар или условия.",
            "manager_request ставь, если клиент просит связать, передать, соединить или позвать живого менеджера/оператора.",
            "greeting ставь для приветствия без конкретного запроса.",
            "off_topic ставь только если вопрос явно не относится к товарам, заказам, доставке, оплате, компании или менеджеру.",
            "Если уверенность ниже 0.7, nextAction должен быть ask_clarifying_question или answer.",
            "entities.products заполняй конкретными названиями товаров, если они есть в сообщении, reply-карточке или недавнем контексте.",
            "entities.question заполняй вопросом клиента, если он есть.",
            "entities.quantity/name/contact заполняй только если клиент реально указал эти данные."
          ].join(" ")
        },
        {
          role: "user",
          content: [
            `Активная сессия заказа: ${orderSession ? "да" : "нет"}`,
            orderSessionContext ? `Текущая order-session:\n${orderSessionContext}` : "",
            `Сообщение клиента: ${normalizedText}`,
            structuredReplyContext ? `Структурированная reply-карточка товара:\n${structuredReplyContext}` : "",
            !structuredReplyContext && replyContext ? `Reply-карточка товара:\n${replyContext}` : "",
            recentContext ? `Недавний диалог:\n${recentContext}` : "",
            'Ответь JSON вида {"intent":"...","confidence":0.0,"entities":{"products":[],"quantity":"","name":"","contact":"","question":""},"nextAction":"answer|show_products|start_order|update_order|ask_clarifying_question|send_to_manager|ignore","reason":"..."}'
          ]
            .filter(Boolean)
            .join("\n\n")
        }
      ]
    }),
    timeoutMs: 5_000,
    retries: 1,
    retryDelayMs: 500
  });

  if (!response.ok) {
    return {
      intent: "unknown",
      confidence: 0,
      reason: `classifier_http_${response.status}`,
      nextAction: "answer",
      entities: {}
    };
  }

  const data = (await response.json().catch(() => null)) as OpenAiChatCompletionResponse | null;
  const parsed = parseTelegramMessageDecisionJson(data?.choices?.[0]?.message?.content || "");

  if (!parsed.valid) {
    return {
      intent: "unknown",
      confidence: 0,
      reason: "classifier_bad_json",
      nextAction: "answer",
      entities: {}
    };
  }

  const decision = normalizeTelegramMessageDecision(parsed.value);
  if (cacheKey) {
    setClassifyUserIntentCache(cacheKey, decision);
  }

  return decision;
}

export async function classifyTelegramMessage({
  text,
  replyToMessageText = "",
  replyProductContext = null,
  recentMessages = [],
  hasActiveOrderSession = false
}: ClassifyTelegramMessageInput): Promise<TelegramMessageDecision> {
  return classifyUserIntent({
    text,
    replyToMessageText,
    recentMessages,
    orderSession: hasActiveOrderSession ? { interest: "", quantity: "", name: "", contact: "" } : null
  });
}

export async function classifyOrderIntent({
  text,
  replyToMessageText = "",
  recentMessages = []
}: ClassifyOrderIntentInput): Promise<OrderIntentDecision> {
  const normalizedText = String(text || "").trim();

  if (!normalizedText || !config.openAiApiKey) {
    return { action: "chat", reason: "empty_or_no_api_key" };
  }

  const recentContext = (Array.isArray(recentMessages) ? recentMessages : [])
    .slice(-8)
    .map((message) => `${message.role === "assistant" ? "Бот" : "Клиент"}: ${message.content}`)
    .join("\n");
  const replyContext = String(replyToMessageText || "").trim();

  const response = await fetchWithRetry("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.openAiApiKey}`
    },
    body: JSON.stringify({
      model: config.openAiModel,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: [
            "Ты классифицируешь намерение клиента для Telegram-бота продавца кожи.",
            "Верни только JSON.",
            "action=start_order только если клиент уже выбрал конкретный товар или явно просит оформить выбранный/указанный товар.",
            "Если клиент просит подобрать, посоветовать, выбрать, узнать наличие, цену, фото, расход или задает вопрос по товару, верни action=chat.",
            "Фразы с покупкой и подбором одновременно, например 'хочу заказать черную кожу, подбери', это chat, потому что сначала нужен подбор.",
            "Если есть reply-карточка конкретного товара и клиент просит оформить/берет именно ее, это start_order.",
            "interest заполняй только конкретным названием товара, если оно есть в сообщении, reply-карточке или недавнем контексте."
          ].join(" ")
        },
        {
          role: "user",
          content: [
            `Сообщение клиента: ${normalizedText}`,
            replyContext ? `Reply-карточка товара:\n${replyContext}` : "",
            recentContext ? `Недавний диалог:\n${recentContext}` : "",
            'Ответь JSON вида {"action":"start_order|chat","interest":"...","reason":"..."}'
          ]
            .filter(Boolean)
            .join("\n\n")
        }
      ]
    }),
    timeoutMs: 5_000,
    retries: 1,
    retryDelayMs: 500
  });

  if (!response.ok) {
    return { action: "chat", reason: `classifier_http_${response.status}` };
  }

  const data = (await response.json().catch(() => null)) as OpenAiChatCompletionResponse | null;
  const raw = data?.choices?.[0]?.message?.content || "";
  const parsed = parseOrderIntentJson(raw);

  if (!parsed.valid) {
    return { action: "chat", reason: "classifier_bad_json" };
  }

  return {
    action: parsed.value.action === "start_order" ? "start_order" : "chat",
    interest: String(parsed.value.interest || "").trim(),
    reason: String(parsed.value.reason || "").trim()
  };
}

export async function classifyOrderStep({
  text,
  session,
  replyToMessageText = "",
  recentMessages = []
}: ClassifyOrderStepInput): Promise<OrderStepDecision> {
  const normalizedText = String(text || "").trim();

  if (!normalizedText || !config.openAiApiKey) {
    return { action: "unknown", reason: "empty_or_no_api_key" };
  }

  const recentContext = (Array.isArray(recentMessages) ? recentMessages : [])
    .slice(-8)
    .map((message) => `${message.role === "assistant" ? "Бот" : "Клиент"}: ${message.content}`)
    .join("\n");
  const sessionContext = [
    `Товар: ${session?.productName || session?.interest || ""}`,
    `Количество: ${session?.quantity || ""}`,
    `Имя: ${session?.name || ""}`,
    `Контакт: ${session?.contact || ""}`,
    `Ожидает подтверждения количества: ${session?.awaitingConfirmation ? "да" : "нет"}`,
    `Ожидает финального подтверждения: ${session?.awaitingFinalConfirmation ? "да" : "нет"}`
  ].join("\n");
  const replyContext = String(replyToMessageText || "").trim();

  const response = await fetchWithRetry("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.openAiApiKey}`
    },
    body: JSON.stringify({
      model: config.openAiModel,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: [
            "Ты классифицируешь следующий шаг оформления заказа в Telegram-боте продавца кожи.",
            "Верни только JSON.",
            "Не используй триггерные слова механически: определяй смысл сообщения с учетом текущей сессии.",
            "Доступные action: set_product, set_quantity, ask_question, confirm_order, edit_order, set_name, set_contact, cancel_order, unknown.",
            "ask_question используй, если клиент задает вопрос внутри заказа: про доставку, сроки, цену, количество, метраж, наличие, фото, что это за кожа, характеристики или условия.",
            "confirm_order используй, если клиент смыслом подтверждает собранный заказ или финальную сводку.",
            "set_quantity используй только если сообщение реально содержит объем/количество для заказа, а не вопрос про возможные метражи.",
            "set_name используй, если бот ожидает имя и сообщение похоже на имя.",
            "set_contact используй, если сообщение содержит телефон, Telegram или иной контакт.",
            "set_product используй, если клиент меняет или уточняет конкретный товар."
          ].join(" ")
        },
        {
          role: "user",
          content: [
            `Текущая сессия заказа:\n${sessionContext}`,
            `Сообщение клиента: ${normalizedText}`,
            replyContext ? `Reply-карточка товара:\n${replyContext}` : "",
            recentContext ? `Недавний диалог:\n${recentContext}` : "",
            'Ответь JSON вида {"action":"...","product":"...","quantity":"...","name":"...","contact":"...","question":"...","reason":"..."}'
          ]
            .filter(Boolean)
            .join("\n\n")
        }
      ]
    }),
    timeoutMs: 5_000,
    retries: 1,
    retryDelayMs: 500
  });

  if (!response.ok) {
    return { action: "unknown", reason: `classifier_http_${response.status}` };
  }

  const data = (await response.json().catch(() => null)) as OpenAiChatCompletionResponse | null;
  const parsed = parseOrderStepJson(data?.choices?.[0]?.message?.content || "");

  if (!parsed.valid) {
    return { action: "unknown", reason: "classifier_bad_json" };
  }

  return normalizeOrderStepDecision(parsed.value);
}

export async function answerManagerQuestion({
  question,
  lead,
  transcript,
  recentMessages
}: AnswerManagerQuestionInput): Promise<string> {
  const normalizedQuestion = String(question || "").trim();

  if (!normalizedQuestion) {
    return "Не вижу вопроса менеджера.";
  }

  if (!config.openAiApiKey) {
    return buildManagerFallback(lead, transcript, recentMessages);
  }

  const contextParts = [
    `ID заявки: ${String(lead?.id || "").trim() || "не указан"}`,
    `Имя клиента: ${String(lead?.name || "").trim() || "не указано"}`,
    `Интерес: ${String(lead?.interest || "").trim() || "не указан"}`,
    `Контакт: ${String(lead?.contact || lead?.phone || "").trim() || "не указан"}`,
    lead?.notes ? `Комментарий: ${String(lead.notes).trim()}` : "",
    transcript ? `Полный диалог:\n${transcript}` : "",
    Array.isArray(recentMessages) && recentMessages.length
      ? `Последние сообщения:\n${recentMessages
          .map((message) => `${message.role === "assistant" ? "Бот" : "Клиент"}: ${message.content}`)
          .join("\n")}`
      : ""
  ]
    .filter(Boolean)
    .join("\n\n");

  const response = await fetchWithRetry("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.openAiApiKey}`
    },
    body: JSON.stringify({
      model: config.openAiModel,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content: [
            "Ты помощник менеджеров по продажам.",
            "Отвечай только на основе переданного контекста по клиенту и заявке.",
            "Если данных в переписке нет, прямо скажи, что этого нет в истории.",
            "Не придумывай факты, статусы оплаты, доставки, подтверждения заказа и контакты.",
            "Ответ должен быть кратким, предметным и на русском."
          ].join(" ")
        },
        {
          role: "user",
          content: `Контекст по клиенту:\n${contextParts}\n\nВопрос менеджера:\n${normalizedQuestion}`
        }
      ]
    }),
    timeoutMs: 15_000,
    retries: 1,
    retryDelayMs: 500
  });

  if (!response.ok) {
    return buildManagerFallback(lead, transcript, recentMessages);
  }

  const data = ((await response.json().catch(() => null)) as OpenAiChatCompletionResponse | null);
  return data?.choices?.[0]?.message?.content?.trim() || buildManagerFallback(lead, transcript, recentMessages);
}

async function createEmbedding(input: string): Promise<number[] | null> {
  const normalizedInput = String(input || "").trim();

  if (!normalizedInput || !config.openAiApiKey) {
    return null;
  }

  const response = await fetchWithRetry("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.openAiApiKey}`
    },
    body: JSON.stringify({
      model: config.openAiEmbeddingModel,
      input: normalizedInput
    }),
    timeoutMs: 10_000,
    retries: 1,
    retryDelayMs: 500
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenAI embeddings error ${response.status}: ${errorText}`);
  }

  const data = (await response.json()) as OpenAiEmbeddingResponse;
  return Array.isArray(data.data?.[0]?.embedding) ? data.data[0].embedding : null;
}

function buildManagerFallback(
  lead?: LeadRecord | null,
  transcript?: string,
  recentMessages?: ChatMessage[]
): string {
  const lastClientMessage = [...(Array.isArray(recentMessages) ? recentMessages : [])]
    .reverse()
    .find((message) => message.role === "user")?.content;

  const parts = [
    `Заявка: ${String(lead?.interest || "").trim() || "не указана"}.`,
    `Контакт: ${String(lead?.contact || lead?.phone || "").trim() || "не указан"}.`,
    lastClientMessage ? `Последнее сообщение клиента: ${lastClientMessage}` : "",
    transcript ? "Если нужен точный ответ, посмотрите историю заявки в сообщении выше." : ""
  ].filter(Boolean);

  return parts.join(" ");
}

function parseOrderStepJson(value: string): { valid: boolean; value: OrderStepResponse } {
  const raw = String(value || "").trim();

  if (!raw) {
    return { valid: false, value: {} };
  }

  try {
    const parsed = JSON.parse(raw) as OrderStepResponse;
    return parsed && typeof parsed === "object" ? { valid: true, value: parsed } : { valid: false, value: {} };
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);

    if (!match) {
      return { valid: false, value: {} };
    }

    try {
      const parsed = JSON.parse(match[0]) as OrderStepResponse;
      return parsed && typeof parsed === "object" ? { valid: true, value: parsed } : { valid: false, value: {} };
    } catch {
      return { valid: false, value: {} };
    }
  }
}

function normalizeOrderStepDecision(value: OrderStepResponse): OrderStepDecision {
  const actions = new Set([
    "set_product",
    "set_quantity",
    "ask_question",
    "confirm_order",
    "edit_order",
    "set_name",
    "set_contact",
    "cancel_order",
    "unknown"
  ]);
  const action = actions.has(String(value.action || "")) ? String(value.action) : "unknown";

  return {
    action: action as OrderStepDecision["action"],
    product: String(value.product || "").trim(),
    quantity: String(value.quantity || "").trim(),
    name: String(value.name || "").trim(),
    contact: String(value.contact || "").trim(),
    question: String(value.question || "").trim(),
    reason: String(value.reason || "").trim()
  };
}

export function clearClassifyUserIntentCache(): void {
  classifyUserIntentCache.clear();
}

export function buildClassifyUserIntentCacheKey(input: ClassifyUserIntentInput): string {
  const text = normalizeIntentCacheText(input.text);
  const reply = normalizeIntentCacheText(input.replyToMessageText || "");
  const replyProduct = normalizeIntentCacheText(formatReplyProductContext(normalizeReplyProductContext(input.replyProductContext || null, input.replyToMessageText || "")));
  const orderSession = normalizeIntentCacheText(
    [
      input.orderSession?.interest || "",
      input.orderSession?.productName || "",
      Array.isArray(input.orderSession?.productNames) ? input.orderSession.productNames.join(",") : "",
      input.orderSession?.quantity || "",
      input.orderSession?.name || "",
      input.orderSession?.contact || "",
      input.orderSession?.awaitingConfirmation ? "qty" : "",
      input.orderSession?.awaitingFinalConfirmation ? "final" : ""
    ].join("|")
  );
  const recent = normalizeIntentCacheText(
    (Array.isArray(input.recentMessages) ? input.recentMessages : [])
      .slice(-4)
      .map((message) => `${message.role === "assistant" ? "a" : "u"}:${normalizeIntentCacheText(message.content)}`)
      .join("|")
  );

  return hashClassifyUserIntentCacheKey([text, reply, replyProduct, orderSession, recent].filter(Boolean).join("||"));
}

function setClassifyUserIntentCache(key: string, decision: IntentDecision): void {
  classifyUserIntentCache.set(key, {
    decision: cloneIntentDecision(decision),
    cachedAt: Date.now()
  });

  pruneClassifyUserIntentCache();

  while (classifyUserIntentCache.size > CLASSIFY_USER_INTENT_CACHE_MAX_SIZE) {
    const oldestKey = classifyUserIntentCache.keys().next().value;
    if (typeof oldestKey !== "string") {
      break;
    }
    classifyUserIntentCache.delete(oldestKey);
  }
}

function isClassifyUserIntentCacheExpired(entry: IntentCacheEntry): boolean {
  return Date.now() - entry.cachedAt > CLASSIFY_USER_INTENT_CACHE_TTL_MS;
}

function pruneClassifyUserIntentCache(): void {
  const now = Date.now();

  for (const [key, entry] of classifyUserIntentCache.entries()) {
    if (now - entry.cachedAt > CLASSIFY_USER_INTENT_CACHE_TTL_MS) {
      classifyUserIntentCache.delete(key);
    }
  }
}

function cloneIntentDecision(decision: IntentDecision): IntentDecision {
  return {
    intent: decision.intent,
    confidence: decision.confidence,
    reason: decision.reason,
    nextAction: decision.nextAction,
    entities: {
      products: Array.isArray(decision.entities?.products) ? [...decision.entities.products] : [],
      quantity: String(decision.entities?.quantity || ""),
      name: String(decision.entities?.name || ""),
      contact: String(decision.entities?.contact || ""),
      question: String(decision.entities?.question || "")
    }
  };
}

function normalizeIntentCacheText(value: string): string {
  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hashClassifyUserIntentCacheKey(value: string): string {
  let hash = 2166136261;
  const input = String(value || "");

  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return `intent:${(hash >>> 0).toString(16)}`;
}

function parseTelegramMessageDecisionJson(value: string): { valid: boolean; value: TelegramMessageDecisionResponse } {
  const raw = String(value || "").trim();

  if (!raw) {
    return { valid: false, value: {} };
  }

  try {
    const parsed = JSON.parse(raw) as TelegramMessageDecisionResponse;
    return parsed && typeof parsed === "object" ? { valid: true, value: parsed } : { valid: false, value: {} };
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);

    if (!match) {
      return { valid: false, value: {} };
    }

    try {
      const parsed = JSON.parse(match[0]) as TelegramMessageDecisionResponse;
      return parsed && typeof parsed === "object" ? { valid: true, value: parsed } : { valid: false, value: {} };
    } catch {
      return { valid: false, value: {} };
    }
  }
}

function normalizeTelegramMessageDecision(value: TelegramMessageDecisionResponse): IntentDecision {
  const intents = new Set([
    "product_question",
    "product_selection",
    "order_start",
    "order_update",
    "order_question",
    "manager_request",
    "greeting",
    "off_topic",
    "unknown"
  ]);
  const nextActions = new Set([
    "answer",
    "show_products",
    "start_order",
    "update_order",
    "ask_clarifying_question",
    "send_to_manager",
    "ignore"
  ]);
  const entities = value.entities && typeof value.entities === "object" ? value.entities : {};
  const products = Array.isArray(entities.products)
    ? entities.products.map((item) => String(item || "").trim()).filter(Boolean)
    : [];

  return {
    intent: intents.has(String(value.intent || "")) ? (String(value.intent) as IntentDecision["intent"]) : "unknown",
    confidence: clampConfidence(value.confidence),
    reason: String(value.reason || "").trim(),
    nextAction: nextActions.has(String(value.nextAction || ""))
      ? (String(value.nextAction) as IntentDecision["nextAction"])
      : "answer",
    entities: {
      products,
      quantity: String(entities.quantity || "").trim(),
      name: String(entities.name || "").trim(),
      contact: String(entities.contact || "").trim(),
      question: String(entities.question || "").trim()
    }
  };
}

function clampConfidence(value: unknown): number {
  const number = Number(value);

  if (!Number.isFinite(number)) {
    return 0;
  }

  return Math.max(0, Math.min(number, 1));
}

function normalizeReplyProductContext(
  value: ReplyProductContext | null | undefined,
  fallbackRawText = ""
): ReplyProductContext | null {
  const rawText = String(value?.rawText || fallbackRawText || "").trim();

  if (!rawText) {
    return null;
  }

  return {
    rawText,
    name: String(value?.name || extractReplyField(rawText, "name") || "").trim(),
    price: String(value?.price || extractReplyPrice(rawText) || "").trim(),
    category: String(value?.category || extractReplyField(rawText, "Категория") || "").trim(),
    color: String(value?.color || extractReplyField(rawText, "Цвет") || "").trim(),
    application: String(value?.application || extractReplyField(rawText, "Назначение") || "").trim(),
    thickness: String(value?.thickness || extractReplyField(rawText, "Толщина") || "").trim(),
    materialType: String(value?.materialType || extractReplyField(rawText, "Сырье") || "").trim(),
    leatherType: String(value?.leatherType || extractReplyField(rawText, "Тип кожи") || "").trim(),
    stock: String(value?.stock || extractReplyField(rawText, "Наличие") || "").trim()
  };
}

function extractReplyField(rawText: string, label: string): string {
  if (label === "name") {
    const firstLine = String(rawText || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !/^ozelif$/i.test(line)) || "";
    const beforePrice = String(rawText || "").match(/^([\s\S]{2,120}?)\s+Цена\s*:/i)?.[1]?.trim();
    const inline = firstLine
      .split(/\s+(?:Цена|Категория|Цвет|Назначение|Толщина|Сырье|Тип кожи|Наличие)\s*:/i)[0]
      ?.trim();
    return String(beforePrice || inline || firstLine)
      .replace(/^ozelif\s+/i, "")
      .replace(/\s+/g, " ")
      .replace(/[.…]+$/u, "")
      .trim();
  }

  const pattern = new RegExp(`${label}\\s*:\\s*([^\\n]+)`, "i");
  return String(rawText || "").match(pattern)?.[1]?.trim() || "";
}

function extractReplyPrice(rawText: string): string {
  return String(rawText || "").match(/Цена:\s*([^\n]+)/i)?.[1]?.trim() || "";
}

function formatReplyProductContext(context: ReplyProductContext | null): string {
  if (!context) {
    return "";
  }

  const lines = [
    context.name ? `Название: ${context.name}` : "",
    context.price ? `Цена: ${context.price}` : "",
    context.category ? `Категория: ${context.category}` : "",
    context.color ? `Цвет: ${context.color}` : "",
    context.application ? `Назначение: ${context.application}` : "",
    context.thickness ? `Толщина: ${context.thickness}` : "",
    context.materialType ? `Сырье: ${context.materialType}` : "",
    context.leatherType ? `Тип кожи: ${context.leatherType}` : "",
    context.stock ? `Наличие: ${context.stock}` : "",
    context.rawText ? `Оригинальный текст карточки: ${context.rawText}` : ""
  ].filter(Boolean);

  return lines.join("\n");
}

function buildReplyContextProduct(context: ReplyProductContext | null): CatalogProduct | null {
  if (!context?.name) {
    return null;
  }

  return {
    id: `reply:${context.name}`,
    name: context.name,
    category: context.category,
    colors: context.color ? [context.color] : [],
    applications: context.application ? [context.application] : [],
    thickness: context.thickness,
    materialType: context.materialType,
    leatherType: context.leatherType,
    stock: context.stock,
    priceFrom: context.price
  };
}

function mergeReplyProductWithProducts(
  replyProduct: CatalogProduct | null,
  products: CatalogProduct[] | undefined
): CatalogProduct[] {
  const list = Array.isArray(products) ? products : [];

  if (!replyProduct?.name) {
    return list;
  }

  const replyName = String(replyProduct.name || "").trim().toLowerCase();
  return [replyProduct, ...list.filter((product) => String(product?.name || "").trim().toLowerCase() !== replyName)];
}

function parseOrderIntentJson(value: string): { valid: boolean; value: OrderIntentResponse } {
  const raw = String(value || "").trim();

  if (!raw) {
    return { valid: false, value: {} };
  }

  try {
    const parsed = JSON.parse(raw) as OrderIntentResponse;
    return parsed && typeof parsed === "object" ? { valid: true, value: parsed } : { valid: false, value: {} };
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);

    if (!match) {
      return { valid: false, value: {} };
    }

    try {
      const parsed = JSON.parse(match[0]) as OrderIntentResponse;
      return parsed && typeof parsed === "object" ? { valid: true, value: parsed } : { valid: false, value: {} };
    } catch {
      return { valid: false, value: {} };
    }
  }
}
