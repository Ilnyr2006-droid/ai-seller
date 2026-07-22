import { config } from "./config.ts";
import { fetchWithRetry } from "./fetch-utils.ts";
import {
  clearChatMessages,
  getChatMessages,
  isWeeklyFollowUpDue,
  listChatsNeedingFollowUp,
  markChatCustomerActivity,
  markChatFollowUpSent
} from "./chat-memory.ts";
import { processChatMessages } from "./chat-service.ts";
import { persistLead } from "./lead-service.ts";
import type {
  ChatMessage,
  ProductAttachment,
  OrderSession,
  TelegramApiMessageResult,
  TelegramApiResponse,
  TelegramLeadThread,
  TelegramMessageDecision,
  TelegramMessage,
  TelegramUpdate
} from "./chat-types.ts";
import { clearOrderSession, getOrderSession } from "./order-memory.ts";
import { handleTelegramOrderFlow } from "./order-service.ts";
import { answerManagerQuestion, classifyUserIntent } from "./openai.ts";
import {
  type ClassificationErrorType,
  getClassificationLogMeta,
  logMessageClassification
} from "./message-classification-log.ts";
import {
  addTelegramLeadThreadGroupMessage,
  getTelegramLeadThreadByClientChatId,
  getTelegramLeadThreadByGroupMessage,
  registerTelegramLeadThread,
  saveManagerGroupChatId,
  updateTelegramLeadThread
} from "./telegram-relay-memory.ts";
import { sendLeadToTelegram } from "./telegram.ts";

const POLL_TIMEOUT_SECONDS = 30;
const RETRY_DELAY_MS = 3000;
const PROCESSED_UPDATE_TTL_MS = 10 * 60 * 1000;
const PROCESSED_UPDATE_MAX_SIZE = 1000;
const FOLLOW_UP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FOLLOW_UP_INACTIVITY_MS = 7 * 24 * 60 * 60 * 1000;
const MANAGER_TO_CLIENT_RE =
  /^(?:\/client(?:\s+|$)|\/askclient(?:\s+|$)|клиенту\s*[:\-]\s*|спроси(?:\s+у\s+клиента)?\s*[:\-]\s*|уточни(?:\s+у\s+клиента)?\s*[:\-]\s*)/i;
const MANAGER_SUMMARY_RE = /^(?:\/summary|\/card|сводка|что\s+по\s+клиенту)\b/i;
const FALSE_ORDER_CONFIRM_RE =
  /(заказ\s+(оформлен|оформил|зафиксирован|принят|передан|будет\s+передан)|ваш\s+заказ\s+(оформлен|принят|зафиксирован))/i;

type TelegramCallPayload = Record<string, unknown>;

type TelegramAttachmentDelivery = {
  attempted: number;
  sent: number;
  failed: number;
};

type TelegramMessageDecisionResolution = {
  decision: TelegramMessageDecision;
  classifierError: boolean;
  fallbackUsed: boolean;
  errorType: ClassificationErrorType | "";
};

const processedTelegramUpdates = new Map<number, number>();
let activeTelegramStop: (() => void) | null = null;

export function startTelegramSellerBot(): () => void {
  if (!config.telegramChatBotToken) {
    console.log("[telegram-bot] TELEGRAM_CHAT_BOT_TOKEN is not set, bot polling skipped");
    return () => undefined;
  }

  if (activeTelegramStop) {
    return activeTelegramStop;
  }

  let offset = 0;
  let stopped = false;
  let initialized = false;

  const poll = async () => {
    while (!stopped) {
      try {
        if (!initialized) {
          await initializeTelegramBot();
          initialized = true;
        }

        const updates = await getUpdates(offset, POLL_TIMEOUT_SECONDS);

        for (const update of updates) {
          offset = Math.max(offset, Number(update.update_id || 0) + 1);

          if (wasTelegramUpdateProcessed(update.update_id)) {
            continue;
          }

          await handleTelegramUpdate(update);
          markTelegramUpdateProcessed(update.update_id);
        }
      } catch (error) {
        console.error("[telegram-bot]", formatTelegramError(error));
        initialized = false;
        await delay(RETRY_DELAY_MS);
      }
    }
  };

  void poll();

  if (config.followUpEnabled) {
    void runFollowUpLoop(() => stopped);
  } else {
    console.log("[telegram-bot] Follow-up loop disabled");
  }

  const stop = () => {
    stopped = true;
    activeTelegramStop = null;
  };

  activeTelegramStop = stop;
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  console.log("[telegram-bot] Polling started");
  return stop;
}

async function initializeTelegramBot(): Promise<void> {
  try {
    const botProfile = await callTelegram<{ username?: string }>("getMe");
    const webhookInfo = await callTelegram<{ url?: string }>("getWebhookInfo");
    const webhookUrl = String(webhookInfo?.result?.url || "").trim();

    if (webhookUrl) {
      console.log(`[telegram-bot] Active webhook found: ${webhookUrl}`);
      await callTelegram("deleteWebhook", { drop_pending_updates: false });
      console.log("[telegram-bot] Webhook removed, long polling enabled");
    }

    const username = botProfile?.result?.username ? `@${botProfile.result.username}` : "unknown";
    console.log(`[telegram-bot] Authorized as ${username}`);
  } catch (error) {
    throw new Error(`Initialization failed: ${formatTelegramError(error)}`);
  }
}

async function handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
  const message = update?.message;
  const chatType = String(message?.chat?.type || "").trim();
  const chatId = String(message?.chat?.id || "").trim();
  const text = String(message?.text || "").trim();

  if (!chatId || !text) {
    return;
  }

  if (chatType === "group" || chatType === "supergroup") {
    await handleManagerGroupMessage(message || {}, chatId, text);
    return;
  }

  await handlePrivateTelegramMessage(message || {}, chatId, text);
}

async function handlePrivateTelegramMessage(
  message: TelegramMessage,
  chatId: string,
  text: string
): Promise<void> {
  await markChatCustomerActivity(buildTelegramChatKey(chatId));
  const relayThread = await getTelegramLeadThreadByClientChatId(chatId);
  const replyToMessageText = extractReplyContextFromMessage(message);
  const replyProductContext = parseReplyProductContext(replyToMessageText);

  if (text === "/start") {
    await sendTelegramMessage(
      chatId,
      [
        "Здравствуйте! Я помогу подобрать кожу по цвету, назначению, толщине и типу материала.",
        "Напишите, что именно вам нужно, например: `нужна черная кожа для сумки`.",
        "Чтобы запустить отдельное оформление заявки, напишите `/order`.",
        "Команда `/cancel` отменяет оформление заказа, а `/reset` очищает память текущего диалога."
      ].join("\n\n")
    );
    return;
  }

  if (text === "/reset") {
    await clearChatMessages(buildTelegramChatKey(chatId));
    await clearOrderSession(chatId);

    if (relayThread?.leadId) {
      await updateTelegramLeadThread(relayThread.leadId, {
        pendingManagerQuestion: ""
      });
    }

    await sendTelegramMessage(chatId, "Память этого чата очищена. Можете начать новый запрос.");
    return;
  }

  const activeOrderSession = await getOrderSession(chatId);
  const recentMessages = await getChatMessages(buildTelegramChatKey(chatId));
  const messageDecisionResolution = await resolveTelegramMessageDecisionWithMeta({
    text,
    replyToMessageText,
    recentMessages,
    orderSession: activeOrderSession
  });
  const messageDecision = messageDecisionResolution.decision;

  if (
    messageDecision.intent === "manager_request" &&
    messageDecision.nextAction === "send_to_manager" &&
    messageDecision.confidence >= 0.7
  ) {
    try {
      const reply = await forwardClientToManager({
        chatId,
        text,
        relayThread,
        telegramUser: message?.from
      });

      await logMessageClassification({
        chatId,
        messageText: text,
        classifier: "telegram_message",
        decision: messageDecision,
        hasOrderSession: Boolean(activeOrderSession),
        actionTaken: "connect_manager",
        replyCardDetected: Boolean(replyToMessageText),
        classifierError: messageDecisionResolution.classifierError,
        fallbackUsed: messageDecisionResolution.fallbackUsed,
        errorType: messageDecisionResolution.errorType || ""
      });
      await sendTelegramMessage(chatId, reply);
    } catch (error) {
      console.error("[telegram-bot:manager-connect]", error);
      await logMessageClassification({
        chatId,
        messageText: text,
        classifier: "telegram_message",
        decision: messageDecision,
        hasOrderSession: Boolean(activeOrderSession),
        actionTaken: "connect_manager_failed",
        replyCardDetected: Boolean(replyToMessageText),
        classifierError: messageDecisionResolution.classifierError,
        fallbackUsed: messageDecisionResolution.fallbackUsed,
        errorType: messageDecisionResolution.errorType || ""
      });
      await sendTelegramMessage(
        chatId,
        "Не удалось передать запрос менеджеру. Попробуйте еще раз чуть позже."
      );
    }

    return;
  }

  let orderFlowResult: { handled: true; reply: string } | null = null;

  try {
    orderFlowResult = await handleTelegramOrderFlow({
      chatId,
      text,
      replyToMessageText,
      messageDecision,
      telegramUser: message?.from
    });
  } catch (error) {
    console.error("[telegram-bot:order]", error);
    await logMessageClassification({
      chatId,
      messageText: text,
      classifier: "telegram_message",
      decision: messageDecision,
      hasOrderSession: Boolean(activeOrderSession),
      actionTaken: "order_flow_exception",
      replyCardDetected: Boolean(replyToMessageText),
      classifierError: true,
      fallbackUsed: false,
      errorType: "order_flow_error",
      data: {
        error_message: error instanceof Error ? error.message : String(error)
      }
    });
    await sendTelegramMessage(
      chatId,
      "Не удалось передать заявку менеджеру. Добавьте бота в рабочую группу и отправьте там любое сообщение, затем повторите попытку."
    );
    return;
  }

  if (orderFlowResult?.handled) {
    await logMessageClassification({
      chatId,
      messageText: text,
      classifier: "telegram_message",
      decision: messageDecision,
      hasOrderSession: Boolean(activeOrderSession),
      actionTaken: "order_flow",
      replyCardDetected: Boolean(replyToMessageText),
      classifierError: messageDecisionResolution.classifierError,
      fallbackUsed: messageDecisionResolution.fallbackUsed,
      errorType: messageDecisionResolution.errorType || ""
    });
    await sendTelegramMessage(chatId, orderFlowResult.reply);
    return;
  }

  if (relayThread?.pendingManagerQuestion) {
    await notifyManagersAboutClientReply({
      thread: relayThread,
      clientMessage: text
    });
    await updateTelegramLeadThread(relayThread.leadId, {
      pendingManagerQuestion: ""
    });
    await sendTelegramMessage(chatId, "Спасибо, передал ответ менеджеру.");
    return;
  }

  await sendChatAction(chatId, "typing");

  try {
    if (message?.reply_to_message) {
      console.log(
        `[telegram-bot:reply-context] chat=${chatId} message_id=${String(
          message?.reply_to_message?.message_id || ""
        )} chars=${replyToMessageText.length}`
      );
    }
    const result = await processChatMessages({
      chatId: buildTelegramChatKey(chatId),
      messages: [{ role: "user", content: text }],
      replyToMessageText,
      replyProductContext
    });

    const safeReply = guardNonOrderConfirmation(result.reply);
    await logMessageClassification({
      chatId,
      messageText: text,
      classifier: "telegram_message",
      decision: messageDecision,
      hasOrderSession: Boolean(activeOrderSession),
      actionTaken: "chat_reply",
      replyCardDetected: Boolean(replyToMessageText),
      classifierError: messageDecisionResolution.classifierError,
      fallbackUsed: messageDecisionResolution.fallbackUsed,
      errorType: messageDecisionResolution.errorType || ""
    });
    await sendTelegramMessage(chatId, safeReply);
    const attachmentDelivery = await sendTelegramAttachments(chatId, result.attachments);

    if (attachmentDelivery.attempted > 0 && attachmentDelivery.sent === 0) {
      await sendTelegramMessage(
        chatId,
        "Не удалось отправить фото автоматически. Напишите название кожи, и я повторю отправку."
      );
    }
  } catch (error) {
    console.error("[telegram-bot:reply]", error);
    await sendTelegramMessage(
      chatId,
      "Не удалось обработать сообщение. Попробуйте повторить запрос чуть позже."
    );
  }
}


function parseReplyProductContext(replyText: string) {
  const rawText = String(replyText || "").trim();

  if (!rawText) {
    return null;
  }

  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstLine = lines.find((line) => !/^ozelif$/i.test(line)) || lines[0] || rawText;
  const name = extractReplyProductName(rawText, firstLine);

  const readField = (label: string) => {
    const pattern = new RegExp(`${label}\\s*:\\s*([^\\n]+)`, "i");
    return rawText.match(pattern)?.[1]?.trim() || "";
  };

  const price = rawText.match(/Цена:\s*([^\n]+)/i)?.[1]?.trim() || "";

  return {
    rawText,
    name,
    price,
    category: readField("Категория"),
    color: readField("Цвет"),
    application: readField("Назначение"),
    thickness: readField("Толщина"),
    materialType: readField("Сырье"),
    leatherType: readField("Тип кожи"),
    stock: readField("Наличие")
  };
}

function extractReplyProductName(rawText: string, firstLine: string): string {
  const text = String(rawText || "").trim();
  const first = String(firstLine || "").trim();
  const beforePrice = text.match(/^([\s\S]{2,120}?)\s+Цена\s*:/i)?.[1]?.trim();

  if (beforePrice) {
    return cleanupReplyProductName(beforePrice);
  }

  const inline = first
    .split(/\s+(?:Цена|Категория|Цвет|Назначение|Толщина|Сырье|Тип кожи|Наличие)\s*:/i)[0]
    ?.trim();

  return cleanupReplyProductName(inline || first);
}

function cleanupReplyProductName(value: string): string {
  return String(value || "")
    .replace(/^ozelif\s+/i, "")
    .replace(/\s+/g, " ")
    .replace(/[.…]+$/u, "")
    .trim();
}

export function isExplicitOrderStart(text: string, replyToMessageText = ""): boolean {
  const normalizedText = normalizeExplicitOrderText(text);
  const hasReplyCard = Boolean(String(replyToMessageText || "").trim());

  if (!normalizedText) {
    return false;
  }

  if (/^\/order(?:\s|$)/i.test(normalizedText)) {
    return true;
  }

  const explicitPrefixes = [
    "хочу заказать",
    "хочу оформить заказ",
    "хочу купить",
    "хочу сделать заказ",
    "давайте оформим",
    "давай оформим",
    "оформляю заказ",
    "оформим заказ",
    "оформить заказ",
    "заказываю",
    "беру",
    "беру это",
    "беру эту",
    "беру этот"
  ];

  if (!explicitPrefixes.some((prefix) => normalizedText === prefix || normalizedText.startsWith(`${prefix} `))) {
    return false;
  }

  if (/(подбер|посовет|выбер|помог|уточн|какой|какая|какие|какую|можно\s+ли|что\s+это|что\s+за|рассчитай|покажи|пришли\s+фото|фото)/i.test(normalizedText)) {
    return false;
  }

  if (!hasReplyCard && /\b(это|эту|этот|эти|такую|такой|такое)\b/i.test(normalizedText)) {
    return false;
  }

  return true;
}

export async function resolveTelegramMessageDecision({
  text,
  replyToMessageText = "",
  recentMessages = [],
  orderSession = null,
  classifier = classifyUserIntent
}: {
  text: string;
  replyToMessageText?: string;
  recentMessages?: ChatMessage[];
  orderSession?: OrderSession | null;
  classifier?: typeof classifyUserIntent;
}): Promise<TelegramMessageDecision> {
  return (await resolveTelegramMessageDecisionWithMeta({
    text,
    replyToMessageText,
    recentMessages,
    orderSession,
    classifier
  })).decision;
}

export async function resolveTelegramMessageDecisionWithMeta({
  text,
  replyToMessageText = "",
  recentMessages = [],
  orderSession = null,
  classifier = classifyUserIntent
}: {
  text: string;
  replyToMessageText?: string;
  recentMessages?: ChatMessage[];
  orderSession?: OrderSession | null;
  classifier?: typeof classifyUserIntent;
}): Promise<TelegramMessageDecisionResolution> {
  if (isExplicitOrderStart(text, replyToMessageText)) {
    return {
      decision: buildExplicitOrderDecision(),
      classifierError: false,
      fallbackUsed: false,
      errorType: ""
    };
  }

  try {
    const decision = await classifier({
      text,
      replyToMessageText,
      replyProductContext: parseReplyProductContext(replyToMessageText),
      recentMessages,
      orderSession
    });
    const meta = getClassificationLogMeta(decision.reason || "");

    if (meta.classifierError) {
      return {
        decision: classifyTelegramMessageHeuristically(text),
        classifierError: true,
        fallbackUsed: true,
        errorType: meta.errorType
      };
    }

    return {
      decision,
      classifierError: false,
      fallbackUsed: false,
      errorType: ""
    };
  } catch (error) {
    console.warn("[telegram-message-classifier]", error instanceof Error ? error.message : String(error));
    return {
      decision: classifyTelegramMessageHeuristically(text),
      classifierError: true,
      fallbackUsed: true,
      errorType: error instanceof Error && /timeout/i.test(error.message) ? "openai_timeout" : "openai_error"
    };
  }
}

function buildExplicitOrderDecision(): TelegramMessageDecision {
  return {
    intent: "order_start",
    confidence: 1,
    reason: "explicit_signal",
    nextAction: "start_order",
    entities: {
      products: [],
      quantity: "",
      name: "",
      contact: "",
      question: ""
    }
  };
}

function normalizeExplicitOrderText(value: string): string {
  return String(value || "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s/]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function guardNonOrderConfirmation(reply: string): string {
  const text = String(reply || "").trim();

  if (!text) {
    return text;
  }

  if (!FALSE_ORDER_CONFIRM_RE.test(text)) {
    return text;
  }

  return [
    "Я могу подтвердить заказ только после оформления заявки в заказном сценарии.",
    "Если хотите оформить, напишите `/order` и я пошагово соберу заказ и передам его менеджеру."
  ].join(" ");
}

function extractReplyContextFromMessage(message: TelegramMessage): string {
  const reply = message?.reply_to_message;

  if (!reply) {
    return "";
  }

  return String(reply.text || reply.caption || "").trim();
}

export function isManagerConnectionRequest(text: string): boolean {
  const normalizedText = String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalizedText) {
    return false;
  }

  const managerTargets = ["менеджер", "оператор", "живой человек", "человек"];
  const connectVerbs = ["соедин", "связ", "перевед", "позов", "переда", "вызов"];

  if (managerTargets.some((target) => normalizedText.includes(target))) {
    if (connectVerbs.some((verb) => normalizedText.includes(verb))) {
      return true;
    }

    if (
      normalizedText.includes("нужен менеджер") ||
      normalizedText.includes("хочу менеджера") ||
      normalizedText.includes("хочу поговорить с менеджером") ||
      normalizedText.includes("свяжите меня с менеджером") ||
      normalizedText.includes("соедините меня с менеджером") ||
      normalizedText.includes("соедините с менеджером") ||
      normalizedText.includes("передайте менеджеру") ||
      normalizedText.includes("переведите на менеджера")
    ) {
      return true;
    }
  }

  return false;
}

function classifyTelegramMessageHeuristically(text: string): TelegramMessageDecision {
  const normalizedText = String(text || "").trim();

  if (isManagerConnectionRequest(normalizedText)) {
    return {
      intent: "manager_request",
      confidence: 0.75,
      reason: "heuristic_manager_request_fallback",
      nextAction: "send_to_manager",
      entities: {}
    };
  }

  return {
    intent: "unknown",
    confidence: 0.4,
    reason: "heuristic_general_fallback",
    nextAction: "answer",
    entities: {}
  };
}

async function forwardClientToManager({
  chatId,
  text,
  relayThread,
  telegramUser
}: {
  chatId: string;
  text: string;
  relayThread: TelegramLeadThread | null;
  telegramUser?: TelegramMessage["from"];
}): Promise<string> {
  const orderSession = await getOrderSession(chatId).catch(() => null);
  const transcript = await buildTranscript(buildTelegramChatKey(chatId));
  const existingLead = relayThread?.leadSnapshot || null;
  const name = buildClientName(telegramUser) || String(existingLead?.name || "").trim() || "Клиент Telegram";
  const phoneCandidates = [
    String(existingLead?.phone || "").trim(),
    String(existingLead?.contact || "").trim(),
    String(orderSession?.contact || "").trim(),
    extractPhone(text)
  ].filter(Boolean);
  const phone = phoneCandidates.map(extractPhone).find(Boolean) || "";
  const contact = buildClientContact({
    telegramUser,
    chatId,
    phone,
    existingLead,
    orderSession
  });
  const notes = [
    "Запрос на соединение с менеджером.",
    text ? `Сообщение клиента: ${text}` : "",
    phone ? `Телефон: ${phone}` : ""
  ]
    .filter(Boolean)
    .join("\n");

  const lead = await persistLead({
    name,
    phone,
    contact,
    interest: String(existingLead?.interest || orderSession?.interest || "Соединить с менеджером").trim(),
    notes,
    transcript,
    source: "Telegram bot manager request"
  });

  const telegramResponse = await sendLeadToTelegram(lead, {
    clientChatId: chatId,
    telegramUser,
    forbiddenChatIds: [chatId]
  });
  const leadMessage = telegramResponse?.result;

  if (leadMessage?.chat?.id && leadMessage?.message_id) {
    await registerTelegramLeadThread({
      lead,
      clientChatId: chatId,
      groupChatId: leadMessage.chat.id,
      groupMessageId: leadMessage.message_id,
      telegramUser
    });

    if (!phone && lead.id) {
      await updateTelegramLeadThread(lead.id, {
        pendingManagerQuestion: "Оставьте, пожалуйста, телефон или Telegram для связи с менеджером."
      });
    }
  }

  await clearOrderSession(chatId);

  if (phone) {
    return "Передал запрос менеджеру. Он свяжется с вами по оставленному номеру и в Telegram.";
  }

  return "Передал запрос менеджеру. Если хотите ускорить связь, отправьте номер телефона следующим сообщением.";
}

function buildTranscript(chatKey: string): Promise<string> {
  return getChatMessages(chatKey).then((messages) =>
    messages
      .slice(-12)
      .map((message) => `${message.role === "assistant" ? "Менеджер-бот" : "Клиент"}: ${message.content}`)
      .join("\n")
  );
}

function buildClientName(telegramUser?: TelegramMessage["from"]): string {
  return [telegramUser?.first_name, telegramUser?.last_name]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(" ");
}

function buildClientContact({
  telegramUser,
  chatId,
  phone,
  existingLead,
  orderSession
}: {
  telegramUser: TelegramMessage["from"] | undefined;
  chatId: string;
  phone: string;
  existingLead: TelegramLeadThread["leadSnapshot"] | null;
  orderSession: { contact?: string; interest?: string } | null;
}): string {
  const username = String(telegramUser?.username || "").trim();
  const fullName = buildClientName(telegramUser);
  const existingContact = String(existingLead?.contact || "").trim();
  const sessionContact = String(orderSession?.contact || "").trim();
  const parts = [
    phone || "",
    username ? `@${username}` : "",
    fullName,
    sessionContact && sessionContact !== existingContact ? sessionContact : "",
    existingContact && existingContact !== sessionContact ? existingContact : "",
    `chat_id=${chatId}`
  ].filter(Boolean);

  return parts.join(", ");
}

function extractPhone(text: string): string {
  const match = String(text || "").match(/(?:\+?\d[\d\s()\-]{7,}\d)/);
  return String(match?.[0] || "").trim();
}

async function handleManagerGroupMessage(
  message: TelegramMessage,
  chatId: string,
  text: string
): Promise<void> {
  await saveManagerGroupChatId(chatId);

  const replyToMessageId = Number(message?.reply_to_message?.message_id || 0);
  const thread = replyToMessageId
    ? await getTelegramLeadThreadByGroupMessage(chatId, replyToMessageId)
    : null;

  if (!thread) {
    return;
  }

  const clientPrompt = extractClientPrompt(text);

  if (clientPrompt) {
    await sendTelegramMessage(thread.clientChatId, clientPrompt);
    await updateTelegramLeadThread(thread.leadId, {
      pendingManagerQuestion: clientPrompt
    });
    const confirmation = await sendTelegramMessage(chatId, `Отправил клиенту: ${clientPrompt}`, {
      replyToMessageId: Number(message.message_id || replyToMessageId || 0)
    });
    await rememberThreadGroupMessage(thread.leadId, chatId, confirmation?.message_id);
    return;
  }

  if (!looksLikeManagerQuestion(text)) {
    const managerText = normalizeManagerMessageToClient(text);

    if (!managerText) {
      return;
    }

    await sendTelegramMessage(thread.clientChatId, managerText);
    await updateTelegramLeadThread(thread.leadId, {
      pendingManagerQuestion: managerText
    });
    const confirmation = await sendTelegramMessage(chatId, `Отправил клиенту: ${managerText}`, {
      replyToMessageId: Number(message.message_id || replyToMessageId || 0)
    });
    await rememberThreadGroupMessage(thread.leadId, chatId, confirmation?.message_id);
    return;
  }

  await sendChatAction(chatId, "typing");

  const answer = await buildManagerAnswer(thread, text);
  const reply = await sendTelegramMessage(chatId, answer, {
    replyToMessageId: Number(message.message_id || replyToMessageId || 0)
  });
  await rememberThreadGroupMessage(thread.leadId, chatId, reply?.message_id);
}

async function runFollowUpLoop(isStopped: () => boolean): Promise<void> {
  while (!isStopped()) {
    try {
      await sendInactiveChatFollowUps();
    } catch (error) {
      console.warn("[telegram-bot:follow-up]", formatTelegramError(error));
    }

    await delay(FOLLOW_UP_INTERVAL_MS);
  }
}

async function sendInactiveChatFollowUps(now = Date.now()): Promise<void> {
  const inactiveBefore = new Date(now - FOLLOW_UP_INACTIVITY_MS).toISOString();
  const candidates = await listChatsNeedingFollowUp(inactiveBefore, 50);

  for (const candidate of candidates) {
    if (
      !isWeeklyFollowUpDue(
        candidate.lastCustomerMessageAt,
        candidate.lastFollowUpAt,
        now,
        FOLLOW_UP_INACTIVITY_MS
      )
    ) {
      continue;
    }

    const chatId = extractTelegramChatId(candidate.chatId);

    if (!chatId) {
      continue;
    }

    const followUpText = [
      "Здравствуйте!",
      "У нас диалог остановился больше недели назад.",
      "Если хотите, я могу предложить новые товары, посчитать полную стоимость заказа или помочь оформить заявку."
    ].join(" ");

    try {
      await sendTelegramMessage(chatId, followUpText);
      await markChatFollowUpSent(candidate.chatId, new Date(now).toISOString());
    } catch (error) {
      console.warn("[telegram-bot:follow-up]", formatTelegramError(error));
    }
  }
}

function wasTelegramUpdateProcessed(updateId: unknown): boolean {
  const id = Number(updateId);

  if (!Number.isFinite(id)) {
    return false;
  }

  pruneProcessedTelegramUpdates();
  return processedTelegramUpdates.has(id);
}

function markTelegramUpdateProcessed(updateId: unknown): void {
  const id = Number(updateId);

  if (!Number.isFinite(id)) {
    return;
  }

  processedTelegramUpdates.set(id, Date.now());
  pruneProcessedTelegramUpdates();
}

function pruneProcessedTelegramUpdates(): void {
  const now = Date.now();

  for (const [id, timestamp] of processedTelegramUpdates.entries()) {
    if (now - timestamp > PROCESSED_UPDATE_TTL_MS) {
      processedTelegramUpdates.delete(id);
    }
  }

  while (processedTelegramUpdates.size > PROCESSED_UPDATE_MAX_SIZE) {
    const firstKey = processedTelegramUpdates.keys().next().value;
    if (typeof firstKey !== "number") {
      break;
    }
    processedTelegramUpdates.delete(firstKey);
  }
}

function buildTelegramChatKey(chatId: string): string {
  return `telegram:${String(chatId || "").trim()}`;
}

function extractTelegramChatId(chatKey: string): string {
  const normalized = String(chatKey || "").trim();
  return normalized.startsWith("telegram:") ? normalized.slice("telegram:".length) : "";
}

async function getUpdates(offset: number, timeout: number): Promise<TelegramUpdate[]> {
  const response = await callTelegram<TelegramUpdate[]>("getUpdates", {
    offset,
    timeout,
    allowed_updates: ["message"]
  });

  if (!response.ok) {
    throw new Error(`Telegram getUpdates failed: ${response.description || "unknown error"}`);
  }

  return Array.isArray(response.result) ? response.result : [];
}

async function sendChatAction(chatId: string, action: string): Promise<void> {
  await callTelegram("sendChatAction", {
    chat_id: chatId,
    action
  }).catch((error: unknown) => {
    console.warn("[telegram-bot:action]", error instanceof Error ? error.message : String(error));
  });
}

async function sendTelegramMessage(
  chatId: string,
  text: string,
  options: { replyToMessageId?: number } = {}
): Promise<TelegramApiMessageResult | undefined> {
  const payload: TelegramCallPayload = {
    chat_id: chatId,
    text
  };

  const replyToMessageId = Number(options?.replyToMessageId || 0);

  if (replyToMessageId > 0) {
    payload.reply_to_message_id = replyToMessageId;
  }

  const response = await callTelegram<TelegramApiMessageResult>("sendMessage", payload);

  if (!response.ok) {
    throw new Error(`Telegram sendMessage failed: ${response.description || "unknown error"}`);
  }

  return response.result;
}

async function sendTelegramAttachments(
  chatId: string,
  attachments: ProductAttachment[]
): Promise<TelegramAttachmentDelivery> {
  const items = (Array.isArray(attachments) ? attachments : []).filter((item) => {
    return String(item?.type || "").trim() === "image" && String(item?.url || "").trim();
  });
  let attempted = 0;
  let sent = 0;

  if (items.length === 0) {
    return { attempted, sent, failed: 0 };
  }

  attempted = items.length;

  for (const item of items) {
    try {
      const response = await callTelegram("sendPhoto", {
        chat_id: chatId,
        photo: String(item.url).trim(),
        caption: buildTelegramProductCaption(item)
      });

      if (!response?.ok) {
        console.warn("[telegram-bot:photo]", response?.description || "unknown sendPhoto error");
        continue;
      }

      sent += 1;
    } catch (error) {
      console.warn("[telegram-bot:photo]", formatTelegramError(error));
    }
  }

  return {
    attempted,
    sent,
    failed: attempted - sent
  };
}

export function buildTelegramProductCaption(attachment: ProductAttachment): string {
  const lines = [
    String(attachment?.name || "").trim(),
    attachment?.price ? `Цена: ${String(attachment.price).trim()}` : "",
    attachment?.category ? `Категория: ${String(attachment.category).trim()}` : "",
    Array.isArray(attachment?.colors) && attachment.colors.length > 0
      ? `Цвет: ${attachment.colors.slice(0, 3).join(", ")}`
      : "",
    Array.isArray(attachment?.applications) && attachment.applications.length > 0
      ? `Назначение: ${attachment.applications.slice(0, 2).join(", ")}`
      : "",
    attachment?.thickness ? `Толщина: ${String(attachment.thickness).trim()}` : "",
    attachment?.materialType ? `Сырье: ${String(attachment.materialType).trim()}` : "",
    attachment?.leatherType ? `Тип кожи: ${String(attachment.leatherType).trim()}` : "",
    attachment?.stock ? `Наличие: ${String(attachment.stock).trim()}` : ""
  ].filter(Boolean);

  return lines.join("\n").slice(0, 1024);
}

async function callTelegram<T = unknown>(
  method: string,
  payload: TelegramCallPayload = {}
): Promise<TelegramApiResponse<T>> {
  const response = await fetchWithRetry(`https://api.telegram.org/bot${config.telegramChatBotToken}/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload),
    timeoutMs: method === "getUpdates" ? (POLL_TIMEOUT_SECONDS + 5) * 1000 : 10_000,
    retries: method === "getUpdates" ? 0 : 2,
    retryDelayMs: 500
  });

  const data = (await response.json().catch(() => null)) as TelegramApiResponse<T> | null;

  if (!response.ok) {
    throw new Error(`Telegram API error ${response.status}: ${data?.description || "invalid response"}`);
  }

  return data || {};
}

function formatTelegramError(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error || "unknown error");

  if (message.includes("401")) {
    return `${message}. Проверь TELEGRAM_CHAT_BOT_TOKEN.`;
  }

  if (message.includes("409")) {
    return `${message}. Похоже, этот бот уже запущен в другом процессе или у него конфликтующий getUpdates/webhook.`;
  }

  return message;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function extractClientPrompt(text: string): string {
  const normalizedText = String(text || "").trim();

  if (!normalizedText) {
    return "";
  }

  if (!MANAGER_TO_CLIENT_RE.test(normalizedText)) {
    return "";
  }

  return normalizeManagerMessageToClient(normalizedText.replace(MANAGER_TO_CLIENT_RE, "").trim());
}

function normalizeManagerMessageToClient(text: string): string {
  const normalizedText = String(text || "").trim();
  const compactText = normalizedText.toLowerCase().replace(/\s+/g, " ");

  if (!normalizedText) {
    return "";
  }

  if (/^(уточни|уточните|уточнить)$/i.test(compactText)) {
    return "Уточните, пожалуйста, детали, чтобы менеджер мог быстрее помочь.";
  }

  if (/^(контакт|контакты|телефон|номер)$/i.test(compactText)) {
    return "Оставьте, пожалуйста, телефон или Telegram для связи с менеджером.";
  }

  return normalizedText;
}

function looksLikeManagerQuestion(text: string): boolean {
  const normalizedText = String(text || "").trim();

  if (!normalizedText) {
    return false;
  }

  return MANAGER_SUMMARY_RE.test(normalizedText) || normalizedText.includes("?");
}

async function buildManagerAnswer(thread: TelegramLeadThread, text: string): Promise<string> {
  const question = MANAGER_SUMMARY_RE.test(String(text || "").trim())
    ? "Дай короткую сводку по клиенту: что он хочет, какие контакты оставил и что было в последних сообщениях."
    : text;
  const recentMessages = await getChatMessages(buildTelegramChatKey(thread.clientChatId));

  return answerManagerQuestion({
    question,
    lead: thread.leadSnapshot,
    transcript: thread.leadSnapshot?.transcript || "",
    recentMessages: recentMessages.slice(-12)
  });
}

async function notifyManagersAboutClientReply({
  thread,
  clientMessage
}: {
  thread: TelegramLeadThread;
  clientMessage: string;
}): Promise<void> {
  const groupChatId = String(thread?.groupChatId || "").trim();
  const rootGroupMessageId = Number(thread?.rootGroupMessageId || 0);
  const prompt = String(thread?.pendingManagerQuestion || "").trim();

  if (!groupChatId || rootGroupMessageId <= 0) {
    return;
  }

  const lines = [
    "Клиент ответил на уточнение.",
    prompt ? `Вопрос менеджера: ${prompt}` : "",
    `Ответ клиента: ${clientMessage}`
  ].filter(Boolean);

  const reply = await sendTelegramMessage(groupChatId, lines.join("\n"), {
    replyToMessageId: rootGroupMessageId
  });
  await rememberThreadGroupMessage(thread.leadId, groupChatId, reply?.message_id);
}

async function rememberThreadGroupMessage(
  leadId: string,
  chatId: string,
  messageId?: number
): Promise<void> {
  if (!leadId || !chatId || !messageId) {
    return;
  }

  await addTelegramLeadThreadGroupMessage(leadId, chatId, messageId);
}
