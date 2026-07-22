import { getChatMessages } from "./chat-memory.ts";
import { clearChatCart, getChatCart, removeCartItem, saveOrderHistoryEntry, upsertCartItem } from "./cart-memory.ts";
import type {
  CartItem,
  CatalogProduct,
  LeadRecord,
  OrderSession,
  OrderStepDecision,
  TelegramMessageDecision,
  TelegramUser
} from "./chat-types.ts";
import { config } from "./config.ts";
import { searchCatalog } from "./database.ts";
import { persistLead } from "./lead-service.ts";
import { classifyOrderIntent, classifyOrderStep } from "./openai.ts";
import { clearOrderSession, getOrderSession, saveOrderSession } from "./order-memory.ts";
import { markLeadDeliveryChannel } from "./lead-delivery-status.ts";
import {
  type ClassificationErrorType,
  getClassificationLogMeta,
  logOrderFlowError,
  logOrderStepClassification
} from "./message-classification-log.ts";
import { sendLeadToTelegram } from "./telegram.ts";
import { registerTelegramLeadThread } from "./telegram-relay-memory.ts";

const ORDER_CANCEL_RE = /^(\/cancel|отмена|отменить|стоп|хватит)$/i;
const ORDER_START_RE = /^\/order(?:\s|$)/i;
const ORDER_CONFIRM_RE = /^(\/confirm|подтверждаю|подтвердить|да|давай|оформляй|оформить)$/i;
const ORDER_EDIT_RE = /^(\/edit|изменить|исправить|другое|неверно|нет)$/i;
const NON_PRODUCT_ORDER_TOPIC_RE =
  /(^|\s)(доставк|оплат|самовывоз|срок|адрес|контакт|телефон|менеджер|консультац|образец|образцы)(\s|$|\?)/i;
const PHONE_RE = /(?:\+?\d[\d\s()\-]{7,}\d)/;
const GENERIC_INTEREST_RE =
  /^(его|ее|её|их|это|этот|эту|этого|этой|такой|такую|товар|позицию|вариант)(?:\s+товар)?$/i;
const QUANTITY_QUESTION_RE = /(\?|^ка(кой|кие|кая|кое)\b|^сколько\b|^есть\b|^быва(ет|ют)\b|^можно\b)/i;

export async function handleTelegramOrderFlow({
  chatId,
  text,
  replyToMessageText,
  messageDecision,
  telegramUser
}: {
  chatId: string;
  text: string;
  replyToMessageText?: string;
  messageDecision?: TelegramMessageDecision | null;
  telegramUser?: TelegramUser;
}): Promise<{ handled: true; reply: string } | null> {
  const normalizedChatId = String(chatId || "").trim();
  const normalizedText = String(text || "").trim();

  if (!normalizedChatId || !normalizedText) {
    return null;
  }

  if (ORDER_CANCEL_RE.test(normalizedText)) {
    const hadSession = await clearOrderSession(normalizedChatId);

    if (!hadSession) {
      return null;
    }

    return {
      handled: true,
      reply:
        "Оформление заказа отменено. Если захотите вернуться, напишите /order или просто скажите, что хотите оформить заказ."
    };
  }

  const existingSession = await getOrderSession(normalizedChatId);

  if (existingSession) {
    return continueOrderFlow({
      chatId: normalizedChatId,
      text: normalizedText,
      replyToMessageText,
      telegramUser,
      session: existingSession
    });
  }

  const hasExplicitStart = ORDER_START_RE.test(normalizedText);
  let seedInterest = "";

  if (!hasExplicitStart) {
    const intent = messageDecision
      ? {
          action:
            messageDecision.intent === "order_start" &&
            messageDecision.nextAction === "start_order" &&
            messageDecision.confidence >= 0.7
              ? ("start_order" as const)
              : ("chat" as const),
          interest: getOrderInterestFromMessageDecision(messageDecision),
          reason: messageDecision.reason || "telegram_message_classifier"
        }
      : await classifyOrderIntent({
          text: normalizedText,
          replyToMessageText,
          recentMessages: await getChatMessages(`telegram:${normalizedChatId}`)
        }).catch((error: unknown) => {
          console.warn("[order-intent]", error instanceof Error ? error.message : String(error));
          return { action: "chat" as const, reason: "classifier_error" };
        });

    if (intent.action !== "start_order") {
      return null;
    }

    seedInterest = String(intent.interest || "").trim();
  }

  if (looksLikeNonProductOrderRequest(normalizedText)) {
    return null;
  }

  const session = createEmptySession();
  if (!seedInterest) {
    seedInterest = await resolveOrderInterest(normalizedChatId, normalizedText, replyToMessageText);
  }

  if (seedInterest) {
    session.interest = seedInterest;
    session.productNames = splitProductNames(seedInterest);
  }

  await saveOrderSession(normalizedChatId, session);

  if (!session.interest) {
    return {
      handled: true,
      reply:
        "Помогу оформить заказ. Напишите, какой товар нужен: название кожи, цвет, толщину или назначение."
    };
  }

  return {
    handled: true,
    reply: [
      `Оформляем заказ. Товар: ${session.interest}.`,
      "Напишите количество, метраж или короткий комментарий по заказу."
    ].join("\n")
  };
}

function getOrderInterestFromMessageDecision(decision: TelegramMessageDecision): string {
  const products = Array.isArray(decision.entities?.products)
    ? decision.entities.products.map((item) => String(item || "").trim()).filter(Boolean)
    : [];

  return products.join(", ");
}

async function continueOrderFlow({
  chatId,
  text,
  replyToMessageText,
  telegramUser,
  session
}: {
  chatId: string;
  text: string;
  replyToMessageText?: string;
  telegramUser?: TelegramUser;
  session: OrderSession;
}): Promise<{ handled: true; reply: string } | null> {
  const nextSession = normalizeSession(session);
  if (!nextSession.productNames?.length && nextSession.interest) {
    nextSession.productNames = splitProductNames(nextSession.interest);
  }
  const recentMessages = await getChatMessages(`telegram:${chatId}`);
  let stepDecision: OrderStepDecision = classifyOrderStepHeuristically(text, nextSession);
  let stepClassifierError = false;
  let stepFallbackUsed = false;
  let stepErrorType: ClassificationErrorType | "" = "";

  try {
    stepDecision = await classifyOrderStep({
      text,
      session: nextSession,
      replyToMessageText,
      recentMessages
    });
    const meta = getClassificationLogMeta(stepDecision.reason || "");
    stepClassifierError = meta.classifierError;
    stepFallbackUsed = meta.fallbackUsed;
    stepErrorType = meta.errorType;

    if (stepClassifierError) {
      stepDecision = classifyOrderStepHeuristically(text, nextSession);
      stepFallbackUsed = true;
    }
  } catch (error) {
    console.warn("[order-step]", error instanceof Error ? error.message : String(error));
    stepDecision = classifyOrderStepHeuristically(text, nextSession);
    stepClassifierError = true;
    stepFallbackUsed = true;
    stepErrorType = error instanceof Error && /timeout/i.test(error.message) ? "openai_timeout" : "openai_error";
  }
  await logOrderStepClassification({
    chatId,
    messageText: text,
    decision: stepDecision,
    replyCardDetected: Boolean(replyToMessageText),
    actionTaken: "classified",
    classifierError: stepClassifierError,
    fallbackUsed: stepFallbackUsed,
    errorType: stepErrorType
  });

  if (stepDecision.action === "cancel_order") {
    await clearOrderSession(chatId);
    return { handled: true, reply: "Оформление заказа отменено." };
  }

  if (stepDecision.action === "ask_question") {
    return {
      handled: true,
      reply: await answerOrderQuestion(chatId, text, nextSession)
    };
  }

  const removeCartSelector = extractRemoveCartSelector(text);
  if (removeCartSelector) {
    const cart = await removeCartItem(chatId, removeCartSelector);
    return {
      handled: true,
      reply: cart.items.length ? `Убрал позицию. Сейчас в корзине:\n${formatCartSummary(cart.items)}` : "Убрал позицию. Корзина сейчас пустая."
    };
  }

  if (stepDecision.action === "edit_order") {
    nextSession.quantity = "";
    nextSession.totalPriceValue = null;
    nextSession.totalPriceLabel = "";
    nextSession.awaitingConfirmation = false;
    nextSession.awaitingFinalConfirmation = false;
    await saveOrderSession(chatId, nextSession);
    return { handled: true, reply: "Хорошо, давайте поправим заказ. Напишите новый товар или количество." };
  }

  if (stepDecision.product) {
    nextSession.interest = stepDecision.product;
    nextSession.productNames = splitProductNames(stepDecision.product);
  }

  if (!nextSession.interest) {
    const resolvedInterest = await resolveOrderInterest(chatId, text, replyToMessageText);
    nextSession.interest = resolvedInterest || text;
    nextSession.productNames = splitProductNames(nextSession.interest);
    await saveOrderSession(chatId, nextSession);
    return {
      handled: true,
      reply: "Принял. Теперь напишите количество, метраж или короткий комментарий по заказу."
    };
  }

  if (!nextSession.quantity || stepDecision.action === "set_quantity") {
    if (looksLikeQuantityQuestion(text)) {
      return {
        handled: true,
        reply:
          "Можно указать количество в любом удобном виде: например `40 футов`, `12 дм2`, `2 шкурки` или просто число. Напишите, сколько нужно для заказа."
      };
    }

    nextSession.quantity = String(stepDecision.quantity || text).trim();
    await hydrateOrderPricingForSession(chatId, nextSession);
    await saveOrderSession(chatId, nextSession);
    return {
      handled: true,
      reply: await buildOrderSummaryReply(chatId, nextSession)
    };
  }

  if (nextSession.awaitingConfirmation) {
    if (ORDER_EDIT_RE.test(text)) {
      nextSession.quantity = "";
      nextSession.totalPriceValue = null;
      nextSession.totalPriceLabel = "";
      nextSession.awaitingConfirmation = false;
      nextSession.awaitingFinalConfirmation = false;
      await saveOrderSession(chatId, nextSession);
      return {
        handled: true,
        reply: "Хорошо, давайте поправим заказ. Напишите количество, метраж или комментарий заново."
      };
    }

    if (stepDecision.action !== "confirm_order" && !ORDER_CONFIRM_RE.test(text)) {
      return {
        handled: true,
        reply: "Если все верно, напишите `подтвердить`. Если хотите изменить количество или товар, напишите `изменить`."
      };
    }

    nextSession.awaitingConfirmation = false;
    await saveOrderSession(chatId, nextSession);
    return {
      handled: true,
      reply: "Отлично. Как к вам обращаться? Напишите имя."
    };
  }

  if (nextSession.awaitingFinalConfirmation) {
    if (ORDER_EDIT_RE.test(text)) {
      nextSession.awaitingFinalConfirmation = false;
      nextSession.contact = "";
      await saveOrderSession(chatId, nextSession);
      return {
        handled: true,
        reply: "Хорошо, поправим финальные данные. Оставьте актуальное имя и телефон или Telegram для связи."
      };
    }

    if (stepDecision.action !== "confirm_order" && !ORDER_CONFIRM_RE.test(text)) {
      return {
        handled: true,
        reply: await buildFinalOrderConfirmationReply(chatId, nextSession)
      };
    }

    nextSession.awaitingFinalConfirmation = false;
    try {
      const lead = await submitOrder(chatId, nextSession, telegramUser);

      if (lead.deliveryStatus?.telegramStatus === "failed") {
        nextSession.awaitingFinalConfirmation = true;
        await saveOrderSession(chatId, nextSession);
      } else {
        await clearOrderSession(chatId);
      }

      return {
        handled: true,
        reply: buildSuccessReply(lead)
      };
    } catch (error) {
      nextSession.awaitingFinalConfirmation = true;
      await saveOrderSession(chatId, nextSession);
      await logOrderFlowError({
        chatId,
        messageText: text,
        decision: {
          intent: "unknown",
          confidence: 0,
          nextAction: "answer",
          reason: "order_flow_error",
          entities: {}
        },
        hasOrderSession: true,
        actionTaken: "submit_order_failed",
        replyCardDetected: Boolean(replyToMessageText),
        step: "submit_order",
        errorMessage: error instanceof Error ? error.message : String(error)
      });
      return {
        handled: true,
        reply:
          "Не удалось завершить отправку заказа менеджеру. Я сохранил данные, попробуйте подтвердить еще раз чуть позже."
      };
    }
  }

  if (!nextSession.name) {
    nextSession.name = String(stepDecision.name || text).trim();
    await saveOrderSession(chatId, nextSession);
    return {
      handled: true,
      reply: "Оставьте телефон или Telegram для связи."
    };
  }

  if (!nextSession.contact) {
    nextSession.contact = String(stepDecision.contact || text).trim();
    nextSession.awaitingFinalConfirmation = true;
    await saveOrderSession(chatId, nextSession);
    return {
      handled: true,
      reply: await buildFinalOrderConfirmationReply(chatId, nextSession)
    };
  }

  return null;
}

async function submitOrder(
  chatId: string,
  session: OrderSession,
  telegramUser?: TelegramUser
): Promise<LeadRecord> {
  const transcript = await buildTranscript(chatId);
  const contactValue = String(session.contact || "").trim();
  const phone = extractPhone(contactValue);
  const telegramContact = buildTelegramContact(telegramUser, chatId, contactValue, phone);
  const cart = await getChatCart(chatId);
  const items = cart.items.length ? cart.items : [buildCartItemFromSession(session)];
  const cartSummary = formatCartSummary(items);
  const notes = [
    cartSummary ? `Корзина:
${cartSummary}` : "",
    session.quantity ? `Количество/детали: ${session.quantity}` : "",
    session.unitPriceLabel ? `Цена за единицу: ${session.unitPriceLabel}` : "",
    session.totalPriceLabel ? `Итого: ${session.totalPriceLabel}` : "",
    Array.isArray(session.suggestedAddons) && session.suggestedAddons.length
      ? `Можно предложить дополнительно: ${session.suggestedAddons.join(", ")}`
      : "",
    telegramContact ? `Telegram: ${telegramContact}` : ""
  ]
    .filter(Boolean)
    .join("\n");

  const lead = await persistLead({
    name: String(session.name || "").trim(),
    phone,
    contact: phone ? telegramContact || contactValue : contactValue || telegramContact,
    interest: formatProductNames(session.productNames?.length ? session.productNames : splitProductNames(session.interest)),
    notes,
    transcript,
    source: "Telegram bot order"
  });

  let telegramResponse: Awaited<ReturnType<typeof sendLeadToTelegram>> | null = null;

  try {
    telegramResponse = await sendLeadToTelegram(lead, {
      clientChatId: chatId,
      telegramUser
    });
    if (lead.id) {
      lead.deliveryStatus = await markLeadDeliveryChannel(lead.id, "telegram", "sent");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (lead.id) {
      lead.deliveryStatus = await markLeadDeliveryChannel(lead.id, "telegram", "failed", message);
    }
    await logOrderFlowError({
      chatId,
      messageText: session.contact || session.name || session.interest || "",
      decision: {
        intent: "unknown",
        confidence: 0,
        nextAction: "answer",
        reason: "order_flow_error",
        entities: {}
      },
      actionTaken: "send_to_manager_failed",
      step: "send_to_manager",
      errorMessage: message
    });
  }
  const leadMessage = telegramResponse?.result;

  if (leadMessage?.chat?.id && leadMessage?.message_id) {
    await registerTelegramLeadThread({
      lead,
      clientChatId: chatId,
      groupChatId: leadMessage.chat.id,
      groupMessageId: leadMessage.message_id,
      telegramUser
    });
  }

  await saveOrderHistoryEntry({ chatId, lead, items });
  await clearChatCart(chatId);

  return lead;
}

function buildCartItemFromSession(session: OrderSession): CartItem {
  return {
    id: "",
    productName: String(session.productName || formatProductNames(session.productNames || []) || session.interest || "").trim(),
    quantity: String(session.quantity || "").trim(),
    unitPriceValue: session.unitPriceValue ?? null,
    unitPriceLabel: String(session.unitPriceLabel || "").trim(),
    totalPriceValue: session.totalPriceValue ?? null,
    totalPriceLabel: String(session.totalPriceLabel || "").trim()
  };
}

function formatCartSummary(items: CartItem[]): string {
  return items
    .filter((item) => item.productName)
    .map((item, index) =>
      [
        `${index + 1}. ${item.productName}`,
        item.quantity ? `количество: ${item.quantity}` : "",
        item.unitPriceLabel ? `цена: ${item.unitPriceLabel}` : "",
        item.totalPriceLabel ? `итого: ${item.totalPriceLabel}` : ""
      ]
        .filter(Boolean)
        .join("; ")
    )
    .join("\n");
}

function classifyOrderStepHeuristically(text: string, session: OrderSession): OrderStepDecision {
  const normalized = String(text || "").trim();

  if (!normalized) {
    return { action: "unknown" };
  }

  if (ORDER_CANCEL_RE.test(normalized)) {
    return { action: "cancel_order" };
  }

  if (ORDER_EDIT_RE.test(normalized)) {
    return { action: "edit_order" };
  }

  if (ORDER_CONFIRM_RE.test(normalized)) {
    return { action: "confirm_order" };
  }

  if (looksLikeOrderQuestion(normalized)) {
    return { action: "ask_question", question: normalized };
  }

  if (!session.contact && PHONE_RE.test(normalized)) {
    return { action: "set_contact", contact: normalized };
  }

  if (parseQuantityValue(normalized) !== null) {
    return { action: "set_quantity", quantity: normalized };
  }

  if (!session.name && session.quantity && isLikelyClientName(normalized)) {
    return { action: "set_name", name: normalized };
  }

  return { action: "unknown" };
}

async function answerOrderQuestion(chatId: string, text: string, session: OrderSession): Promise<string> {
  const normalized = normalizeSearchText(text);
  const cart = await getChatCart(chatId);
  const items = cart.items.length ? cart.items : [];
  const title = formatProductNames(session.productNames?.length ? session.productNames : splitProductNames(session.interest)) || session.productName || session.interest || "выбранному товару";

  if (/доставк|срок|дней|когда|отправ/i.test(normalized)) {
    return [
      config.company.delivery ? `Доставка: ${config.company.delivery}.` : "Доставка и сроки зависят от региона.",
      "Точный срок менеджер подтвердит после проверки наличия и адреса доставки.",
      getOrderStepReminder(session)
    ].join(" ");
  }

  if (/метраж|количеств|сколько|фут|дм2|шкур|кож/i.test(normalized)) {
    return [
      `По заказу ${title} можно указать количество в удобном виде: например 40 футов, 12 дм2 или 2 шкурки.`,
      items.length ? `Сейчас в корзине: ${formatCartSummary(items)}.` : "",
      "Если нужно изменить количество, просто напишите новое количество, например: 7 кож каждой.",
      getOrderStepReminder(session)
    ].filter(Boolean).join(" ");
  }

  if (/цен|стоимост|итог/i.test(normalized)) {
    const answer = session.unitPriceLabel
      ? `По заказу ${title} цена за единицу: ${session.unitPriceLabel}. Итог пересчитаю после точного количества.`
      : `По заказу ${title} точную цену за единицу нужно уточнить у менеджера.`;
    return [answer, getOrderStepReminder(session)].filter(Boolean).join(" ");
  }

  return [`Сейчас оформляем ${title}. Можете задать вопрос по товару или доставке.`, getOrderStepReminder(session)]
    .filter(Boolean)
    .join(" ");
}

function getOrderStepReminder(session: OrderSession): string {
  if (session.awaitingFinalConfirmation) {
    return "Если все верно, напишите `подтвердить`.";
  }

  if (session.awaitingConfirmation) {
    return "Если все верно, напишите `подтвердить`. Если нужно изменить — `изменить`.";
  }

  if (!session.quantity) {
    return "Напишите количество, когда будете готовы.";
  }

  if (!session.contact) {
    return "Оставьте телефон или Telegram, когда будете готовы.";
  }

  return "";
}

async function hydrateOrderPricingForSession(chatId: string, session: OrderSession): Promise<void> {
  const productNames = session.productNames?.length ? session.productNames : splitProductNames(session.interest);

  if (productNames.length <= 1) {
    hydrateOrderPricing(session, await lookupCatalogProduct(session.interest));
    await upsertCartItem(chatId, buildCartItemFromSession(session));
    return;
  }

  const quantityMap = buildQuantityByProduct(session.quantity, productNames);
  const cartItems: CartItem[] = [];

  for (const productName of productNames) {
    const product = await lookupCatalogProduct(productName);
    const itemSession = normalizeSession({ ...session, interest: productName, productName, quantity: quantityMap.get(productName) || session.quantity });
    hydrateOrderPricing(itemSession, product);
    const item = buildCartItemFromSession(itemSession);
    cartItems.push(item);
    await upsertCartItem(chatId, item);
  }

  session.productName = formatProductNames(productNames);
  session.unitPriceValue = null;
  session.unitPriceLabel = cartItems.map((item) => `${item.productName}: ${item.unitPriceLabel || "цену уточнить"}`).join("; ");
  session.totalPriceValue = null;
  session.totalPriceLabel = cartItems.map((item) => `${item.productName}: ${item.totalPriceLabel || "итог уточнить"}`).join("; ");
  session.awaitingConfirmation = true;
}

function splitProductNames(value: string): string[] {
  return String(value || "")
    .split(/\s*(?:,|;|\+| и |\n)\s*/i)
    .map((item) => item.trim())
    .filter(Boolean)
    .filter((item, index, list) => list.findIndex((other) => normalizeSearchText(other) === normalizeSearchText(item)) === index);
}

function formatProductNames(values: string[]): string {
  return values.map((item) => String(item || "").trim()).filter(Boolean).join(", ");
}

function buildQuantityByProduct(quantity: string, productNames: string[]): Map<string, string> {
  const result = new Map<string, string>();
  const normalizedQuantity = String(quantity || "").trim();
  const eachMatch = normalizedQuantity.match(/(?:по\s*)?(\d+(?:[.,]\d+)?)\s*(кож|шкур|шт|фут|дм2|м2)?\s*(?:кажд|на\s+кажд)/i);

  if (eachMatch) {
    const unit = eachMatch[2] ? ` ${eachMatch[2]}` : "";
    const value = `${eachMatch[1]}${unit}`.trim();
    for (const name of productNames) {
      result.set(name, value);
    }
    return result;
  }

  for (const name of productNames) {
    result.set(name, normalizedQuantity);
  }

  return result;
}

async function buildTranscript(chatId: string): Promise<string> {
  const messages = await getChatMessages(`telegram:${chatId}`);

  return messages
    .slice(-12)
    .map((message) => `${message.role === "assistant" ? "Менеджер-бот" : "Клиент"}: ${message.content}`)
    .join("\n");
}

function buildSuccessReply(lead: LeadRecord): string {
  if (lead.deliveryStatus?.telegramStatus === "failed") {
    return [
      "Заявка сохранена, но автоматически отправить ее менеджеру сейчас не получилось.",
      "Мы видим ошибку отправки и не будем создавать дубль заявки при повторном сообщении."
    ].join(" ");
  }

  const contactHint =
    lead.phone || lead.contact ? "Менеджер свяжется с вами по оставленному контакту." : "";
  return ["Заказ принят и отправлен менеджеру.", contactHint].filter(Boolean).join(" ");
}

function buildTelegramContact(
  telegramUser: TelegramUser | undefined,
  chatId: string,
  fallbackContact: string,
  phone: string
): string {
  const username = String(telegramUser?.username || "").trim();
  const fullName = [telegramUser?.first_name, telegramUser?.last_name]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(" ");
  const parts = [username ? `@${username}` : "", fullName, `chat_id=${chatId}`].filter(Boolean);
  const preferred = parts.join(", ");

  if (phone) {
    return preferred || "";
  }

  const fallback = String(fallbackContact || "").trim();
  return [fallback && fallback !== preferred ? fallback : "", preferred].filter(Boolean).join(", ");
}

function extractInterestFromStart(text: string): string {
  const normalized = String(text || "").trim();
  const cleaned = normalized
    .replace(ORDER_START_RE, " ")
    .replace(/(^|\s)(пожалуйста|плиз|pls)(?=\s|$)/gi, " ")
    .replace(/(^|\s)(у\s+вас(?:\s+есть)?|у\s+тебя(?:\s+есть)?)(?=\s|$)/gi, " ")
    .replace(/(^|\s)(можно|хочу|нужно|надо)(?=\s|$)/gi, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
    .trim();

  return cleaned && cleaned.length >= 3 ? cleaned : "";
}

async function resolveOrderInterest(chatId: string, text: string, replyToMessageText = ""): Promise<string> {
  const quotedInterest = await findExplicitProductName(replyToMessageText);

  if (quotedInterest) {
    return quotedInterest;
  }

  const directInterest = extractInterestFromStart(text);

  if (directInterest && !isGenericInterest(directInterest)) {
    return directInterest;
  }

  const contextualInterest = await inferInterestFromRecentMessages(chatId);

  if (contextualInterest) {
    return contextualInterest;
  }

  return isGenericInterest(directInterest) ? "" : directInterest;
}

async function inferInterestFromRecentMessages(chatId: string): Promise<string> {
  const messages = await getChatMessages(`telegram:${chatId}`);
  const recentMessages = [...messages].reverse().slice(0, 8);

  for (const message of recentMessages) {
    const productName = await findExplicitProductName(message.content);

    if (productName) {
      return productName;
    }
  }

  return "";
}

async function findExplicitProductName(text: string): Promise<string> {
  const normalizedText = String(text || "").trim();

  if (!normalizedText || normalizedText.length < 3) {
    return "";
  }

  const products = await safeSearchCatalogProducts(normalizedText, 5, "findExplicitProductName");
  const haystack = normalizeSearchText(normalizedText);

  for (const product of products) {
    const productName = String(product?.name || "").trim();

    if (productName && haystack.includes(normalizeSearchText(productName))) {
      return productName;
    }
  }

  return "";
}

async function safeSearchCatalogProducts(query: string, limit: number, source: string): Promise<CatalogProduct[]> {
  try {
    const results = await searchCatalog(query, limit);
    return Array.isArray(results?.products) ? results.products : [];
  } catch (error) {
    console.warn(`[order-catalog:${source}]`, error instanceof Error ? error.message : String(error));
    return [];
  }
}

function isGenericInterest(value: string): boolean {
  const normalized = normalizeSearchText(value).replace(/\s+товар$/, "").trim();
  return !normalized || GENERIC_INTEREST_RE.test(normalized) || looksLikeNonProductOrderRequest(normalized);
}

function extractRemoveCartSelector(value: string): string | number | null {
  const normalized = normalizeSearchText(value);

  if (!/(убери|удали|удалить|убрать|исключи)/i.test(normalized)) {
    return null;
  }

  const numberMatch = normalized.match(/(?:позици[юяи]|товар|пункт)?\s*(\d+)/i);
  if (numberMatch) {
    return Number(numberMatch[1]);
  }

  return normalized
    .replace(/(убери|удали|удалить|убрать|исключи|позицию|позиция|товар|из корзины)/gi, " ")
    .replace(/\s+/g, " ")
    .trim() || null;
}

function looksLikeQuantityQuestion(value: string): boolean {
  const normalized = String(value || "").trim().toLowerCase();

  if (!normalized) {
    return false;
  }

  if (!QUANTITY_QUESTION_RE.test(normalized)) {
    return false;
  }

  return parseQuantityValue(normalized) === null;
}

function looksLikeOrderQuestion(value: string): boolean {
  const normalized = String(value || "").trim();

  if (!normalized) {
    return false;
  }

  if (normalized.includes("?")) {
    return true;
  }

  return /доставк|срок|дней|когда|оплат|цен|стоимост|итог|налич|фото|характерист|что это|какая|какой|какое|какие|скидк|самовывоз|адрес/i.test(
    normalized
  );
}

function isLikelyClientName(value: string): boolean {
  const normalized = String(value || "").trim();

  if (!normalized || normalized.length > 80) {
    return false;
  }

  if (PHONE_RE.test(normalized) || /\d/.test(normalized) || looksLikeOrderQuestion(normalized)) {
    return false;
  }

  if (/доставк|оплат|цен|скидк|фото|налич|сколько|метраж|шкур|фут|дм2|заказ|подтверд|измен/i.test(normalized)) {
    return false;
  }

  return /^[\p{L}\s.'-]{2,80}$/u.test(normalized);
}

function looksLikeNonProductOrderRequest(value: string): boolean {
  const normalized = normalizeSearchText(value);

  if (!normalized) {
    return false;
  }

  if (!NON_PRODUCT_ORDER_TOPIC_RE.test(normalized)) {
    return false;
  }

  return !/(^|\s)(кожа|кожи|товар|материал|замша|шкура|овчина|краст|куртк|сумк|ремень|обув|мебел)(\s|$)/i.test(
    normalized
  );
}

function normalizeSearchText(value: string): string {
  return String(value || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPhone(value: string): string {
  const match = String(value || "").match(PHONE_RE);
  return match ? match[0].replace(/\s+/g, " ").trim() : "";
}

function createEmptySession(): OrderSession {
  return {
    interest: "",
    quantity: "",
    name: "",
    contact: "",
    productName: "",
    unitPriceValue: null,
    unitPriceLabel: "",
    totalPriceValue: null,
    totalPriceLabel: "",
    suggestedAddons: [],
    awaitingConfirmation: false,
    awaitingFinalConfirmation: false
  };
}

function normalizeSession(session: Partial<OrderSession> | null | undefined): OrderSession {
  return {
    interest: String(session?.interest || "").trim(),
    quantity: String(session?.quantity || "").trim(),
    name: String(session?.name || "").trim(),
    contact: String(session?.contact || "").trim(),
    productName: String(session?.productName || "").trim(),
    productNames: Array.isArray(session?.productNames)
      ? session.productNames.map((item) => String(item || "").trim()).filter(Boolean)
      : splitProductNames(String(session?.interest || "")),
    unitPriceValue: Number.isFinite(Number(session?.unitPriceValue)) ? Number(session?.unitPriceValue) : null,
    unitPriceLabel: String(session?.unitPriceLabel || "").trim(),
    totalPriceValue: Number.isFinite(Number(session?.totalPriceValue)) ? Number(session?.totalPriceValue) : null,
    totalPriceLabel: String(session?.totalPriceLabel || "").trim(),
    suggestedAddons: Array.isArray(session?.suggestedAddons)
      ? session.suggestedAddons.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 2)
      : [],
    awaitingConfirmation: Boolean(session?.awaitingConfirmation),
    awaitingFinalConfirmation: Boolean(session?.awaitingFinalConfirmation)
  };
}

async function lookupCatalogProduct(interest: string): Promise<CatalogProduct | null> {
  const normalizedInterest = String(interest || "").trim();

  if (!normalizedInterest) {
    return null;
  }

  const products = await safeSearchCatalogProducts(normalizedInterest, 6, "lookupCatalogProduct");
  const normalizedNeedle = normalizeSearchText(normalizedInterest);

  const exactMatch =
    products.find((product) => normalizeSearchText(String(product?.name || "")) === normalizedNeedle) ||
    products.find((product) => normalizedNeedle.includes(normalizeSearchText(String(product?.name || ""))));

  return exactMatch || products[0] || null;
}

function hydrateOrderPricing(session: OrderSession, product: CatalogProduct | null): void {
  const pricing = getProductPricing(product);
  const quantityValue = parseQuantityValue(session.quantity);
  const addons = getSuggestedAddons(product);

  if (product?.name) {
    session.productName = String(product.name).trim();
  }

  session.unitPriceValue = pricing.value;
  session.unitPriceLabel = pricing.label;
  session.suggestedAddons = addons;

  if (pricing.value && quantityValue) {
    session.totalPriceValue = roundPrice(pricing.value * quantityValue);
    session.totalPriceLabel = formatMoney(session.totalPriceValue, pricing.currency, pricing.unit, quantityValue);
  } else {
    session.totalPriceValue = null;
    session.totalPriceLabel = "";
  }

  session.awaitingConfirmation = true;
}

async function buildFinalOrderConfirmationReply(chatId: string, session: OrderSession): Promise<string> {
  const cart = await getChatCart(chatId);
  const items = cart.items.length ? cart.items : [buildCartItemFromSession(session)];
  const productTitle =
    formatProductNames(session.productNames?.length ? session.productNames : splitProductNames(session.interest)) ||
    session.productName ||
    session.interest ||
    "не указан";
  const lines = [
    "Проверьте заказ перед отправкой менеджеру.",
    items.length > 1 ? `Позиции:\n${formatCartSummary(items)}` : `Товар: ${productTitle}`,
    items.length <= 1 && session.quantity ? `Количество: ${session.quantity}` : "",
    session.name ? `Имя: ${session.name}` : "",
    session.contact ? `Контакт: ${session.contact}` : "",
    items.length <= 1 && session.unitPriceLabel ? `Цена за единицу: ${session.unitPriceLabel}` : "",
    items.length <= 1 && session.totalPriceLabel ? `Ориентировочная сумма: ${session.totalPriceLabel}` : "",
    "После подтверждения я отправлю заявку менеджеру и запишу ее в таблицу.",
    "Проверьте заказ. Если всё верно, напишите `подтвердить`. Если нужно изменить — `изменить`. Если отменить — `отмена`."
  ];

  return lines.filter(Boolean).join("\n");
}

async function buildOrderSummaryReply(chatId: string, session: OrderSession): Promise<string> {
  const cart = await getChatCart(chatId);
  const items = cart.items.length ? cart.items : [buildCartItemFromSession(session)];
  const title = items.length > 1 ? "несколько товаров" : session.productName || session.interest;
  const lines = [
    "Собрал заказ.",
    title ? `Товар: ${title}` : "",
    items.length > 1 ? `Позиции:\n${formatCartSummary(items)}` : "",
    items.length <= 1 && session.quantity ? `Количество: ${session.quantity}` : "",
    items.length <= 1 && session.unitPriceLabel ? `Цена за единицу: ${session.unitPriceLabel}` : "",
    items.length <= 1 && session.totalPriceLabel
      ? `Ориентировочная полная стоимость: ${session.totalPriceLabel}`
      : "",
    !session.totalPriceLabel && items.length <= 1
      ? "Полную стоимость пока точно не считаю: не хватает точной цены за единицу или корректного количества."
      : ""
  ];

  if (Array.isArray(session.suggestedAddons) && session.suggestedAddons.length && items.length <= 1) {
    lines.push(`К заказу могу сразу предложить: ${session.suggestedAddons.join(", ")}.`);
  }

  lines.push("Если все верно, напишите `подтвердить`. Если нужно изменить количество или товар, напишите `изменить`.");
  return lines.filter(Boolean).join("\n");
}


export function parseQuantityValue(value: string): number | null {
  const normalized = String(value || "")
    .toLowerCase()
    .replace(",", ".")
    .trim();
  const match = normalized.match(/(\d+(?:\.\d+)?)/);

  if (!match) {
    return null;
  }

  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function getProductPricing(product: CatalogProduct | null): {
  value: number | null;
  currency: string;
  unit: string;
  label: string;
} {
  const pricing = product?.pricing || null;
  const value = Number(pricing?.from ?? product?.priceFromValue);
  const currency = normalizeCurrency(String(pricing?.currency || ""));
  const unit = String(pricing?.unit || product?.unit || "").trim();
  const approximate = Boolean(pricing?.approximate);
  const label =
    Number.isFinite(value) && value > 0
      ? `${approximate ? "~" : ""}${formatMoney(value, currency, unit)}`
      : String(pricing?.fromText || product?.priceFrom || "").trim();

  return {
    value: Number.isFinite(value) && value > 0 ? value : null,
    currency,
    unit,
    label
  };
}

function getSuggestedAddons(product: CatalogProduct | null): string[] {
  const variants = Array.isArray((product as { variants?: Array<{ title?: unknown }> } | null)?.variants)
    ? ((product as { variants?: Array<{ title?: unknown }> }).variants || [])
        .map((item) => String(item?.title || "").trim())
        .filter(Boolean)
        .slice(0, 2)
    : [];

  if (variants.length > 0) {
    return variants;
  }

  const category = String(product?.category || "").trim();
  return category ? [`другой вариант из категории ${category}`] : [];
}

function normalizeCurrency(currency: string): string {
  const normalized = String(currency || "").trim().toUpperCase();

  if (normalized === "RUB" || normalized === "RUR" || normalized === "₽" || normalized === "РУБ") {
    return "RUB";
  }

  return normalized;
}

function formatMoney(value: number, currency = "RUB", unit = "", quantity?: number): string {
  const amount = Number.isInteger(value) ? String(value) : value.toFixed(2);
  const suffix = unit ? ` / ${unit}` : "";
  const quantitySuffix = Number.isFinite(quantity) ? ` за ${quantity} ${unit || "ед."}` : "";
  const money = normalizeCurrency(currency) === "RUB" || !currency ? `${amount} руб.` : `${amount} ${currency}`;
  return `${money}${suffix}${quantitySuffix}`.trim();
}

function roundPrice(value: number): number {
  return Math.round(value * 100) / 100;
}
