import crypto from "crypto";
import db from "./database-sqlite.ts";
import type { IntentDecision, OrderStepDecision } from "./chat-types.ts";

const PHONE_RE = /(?:\+?\d[\d\s()\-]{7,}\d)/g;
export type ClassificationErrorType =
  | "openai_timeout"
  | "openai_http"
  | "parse_error"
  | "openai_unavailable"
  | "openai_error"
  | "order_flow_error";

export type ClassificationLogMeta = {
  classifierError?: boolean;
  fallbackUsed?: boolean;
  errorType?: ClassificationErrorType | "";
};

export function getClassificationLogMeta(reason: string): Required<ClassificationLogMeta> {
  const normalized = String(reason || "").trim();

  if (!normalized) {
    return { classifierError: false, fallbackUsed: false, errorType: "" };
  }

  if (normalized === "empty_or_no_api_key") {
    return { classifierError: true, fallbackUsed: true, errorType: "openai_unavailable" };
  }

  if (normalized.startsWith("classifier_http_")) {
    return { classifierError: true, fallbackUsed: true, errorType: "openai_http" };
  }

  if (normalized === "classifier_bad_json") {
    return { classifierError: true, fallbackUsed: true, errorType: "parse_error" };
  }

  if (normalized === "classifier_timeout") {
    return { classifierError: true, fallbackUsed: true, errorType: "openai_timeout" };
  }

  if (normalized === "classifier_error" || normalized === "openai_error") {
    return { classifierError: true, fallbackUsed: true, errorType: "openai_error" };
  }

  if (normalized === "order_flow_error") {
    return { classifierError: true, fallbackUsed: false, errorType: "order_flow_error" };
  }

  return { classifierError: false, fallbackUsed: false, errorType: "" };
}

export async function logMessageClassification({
  chatId,
  messageText,
  classifier = "",
  decision,
  hasOrderSession = false,
  actionTaken,
  data = {},
  replyCardDetected = false,
  classifierError = false,
  fallbackUsed = false,
  errorType = ""
}: {
  chatId: string;
  messageText: string;
  classifier?: string;
  decision: IntentDecision;
  hasOrderSession?: boolean;
  actionTaken: string;
  data?: Record<string, unknown>;
  replyCardDetected?: boolean;
  classifierError?: boolean;
  fallbackUsed?: boolean;
  errorType?: ClassificationErrorType | "";
}): Promise<void> {
  try {
    const safeDecision = maskPhonesInValue(decision) as IntentDecision;
    const safeData = maskPhonesInValue({
      classifier,
      replyCardDetected,
      classifier_error: classifierError,
      fallback_used: fallbackUsed,
      error_type: errorType,
      decision: safeDecision,
      ...data
    });
    db.prepare(
      `INSERT INTO intent_classification_log (
        id, created_at, chat_id, user_text, has_order_session, intent, confidence,
        next_action, entities, reason, action_taken, data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      crypto.randomUUID(),
      new Date().toISOString(),
      String(chatId || "").trim(),
      maskPhonesInText(String(messageText || "").trim()).slice(0, 4000),
      hasOrderSession ? 1 : 0,
      String(safeDecision.intent || "").trim(),
      Number.isFinite(Number(safeDecision.confidence)) ? Number(safeDecision.confidence) : 0,
      String(safeDecision.nextAction || "").trim(),
      JSON.stringify(safeDecision.entities || {}),
      String(safeDecision.reason || "").trim().slice(0, 2000),
      String(actionTaken || "").trim(),
      JSON.stringify(safeData)
    );
  } catch (error) {
    console.warn("[message-classification-log]", error instanceof Error ? error.message : String(error));
  }
}

export async function logOrderStepClassification({
  chatId,
  messageText,
  decision,
  hasOrderSession = true,
  actionTaken,
  replyCardDetected = false,
  classifierError = false,
  fallbackUsed = false,
  errorType = ""
}: {
  chatId: string;
  messageText: string;
  decision: OrderStepDecision;
  hasOrderSession?: boolean;
  actionTaken: string;
  replyCardDetected?: boolean;
  classifierError?: boolean;
  fallbackUsed?: boolean;
  errorType?: ClassificationErrorType | "";
}): Promise<void> {
  const safeDecision = maskPhonesInValue(decision) as OrderStepDecision;
  await logMessageClassification({
    chatId,
    messageText,
    classifier: "order_step",
    hasOrderSession,
    actionTaken,
    replyCardDetected,
    classifierError,
    fallbackUsed,
    errorType,
    decision: {
      intent: "order_update",
      confidence: 1,
      nextAction: safeDecision.action === "ask_question" ? "answer" : "update_order",
      reason: safeDecision.reason || safeDecision.action,
      entities: {
        products: safeDecision.product ? [safeDecision.product] : [],
        quantity: safeDecision.quantity || "",
        name: safeDecision.name || "",
        contact: safeDecision.contact || "",
        question: safeDecision.question || ""
      }
    },
    data: {
      classifierName: "order_step",
      action: safeDecision.action,
      product: safeDecision.product || "",
      quantity: safeDecision.quantity || "",
      contact: safeDecision.contact || "",
      reason: safeDecision.reason || ""
    }
  });
}

export async function logOrderFlowError({
  chatId,
  messageText,
  decision,
  hasOrderSession = false,
  actionTaken,
  replyCardDetected = false,
  step = "",
  errorType = "order_flow_error",
  errorMessage = ""
}: {
  chatId: string;
  messageText: string;
  decision: IntentDecision;
  hasOrderSession?: boolean;
  actionTaken: string;
  replyCardDetected?: boolean;
  step?: string;
  errorType?: ClassificationErrorType | "";
  errorMessage?: string;
}): Promise<void> {
  await logMessageClassification({
    chatId,
    messageText,
    classifier: "order_flow",
    decision,
    hasOrderSession,
    actionTaken,
    replyCardDetected,
    classifierError: true,
    fallbackUsed: false,
    errorType: errorType || "order_flow_error",
    data: {
      step,
      error_message: String(errorMessage || "").slice(0, 1000)
    }
  });
}

export function maskPhoneForLog(value: string): string {
  const digits = String(value || "").replace(/\D/g, "");

  if (digits.length < 8) {
    return value;
  }

  return `${digits.slice(0, 4)}****${digits.slice(-3)}`;
}

function maskPhonesInText(value: string): string {
  return String(value || "").replace(PHONE_RE, (match) => maskPhoneForLog(match));
}

function maskPhonesInValue(value: unknown): unknown {
  if (typeof value === "string") {
    return maskPhonesInText(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => maskPhonesInValue(item));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, maskPhonesInValue(item)])
    );
  }

  return value;
}
