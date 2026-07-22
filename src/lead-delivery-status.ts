import db from "./database-sqlite.ts";
import type { LeadDeliveryChannelStatus, LeadDeliveryStatus } from "./chat-types.ts";

export async function initLeadDeliveryStatus(leadId: string): Promise<LeadDeliveryStatus> {
  const id = normalizeLeadId(leadId);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO lead_delivery_status (
      lead_id, created_at, updated_at, sheet_status, sheet_error, sheet_attempts,
      telegram_status, telegram_error, telegram_attempts, data
    ) VALUES (?, ?, ?, 'pending', '', 0, 'pending', '', 0, '{}')
    ON CONFLICT(lead_id) DO NOTHING`
  ).run(id, now, now);
  return getLeadDeliveryStatus(id);
}

export async function markLeadDeliveryChannel(
  leadId: string,
  channel: "sheet" | "telegram",
  status: LeadDeliveryChannelStatus,
  error = ""
): Promise<LeadDeliveryStatus> {
  const id = normalizeLeadId(leadId);
  await initLeadDeliveryStatus(id);
  const now = new Date().toISOString();
  const statusColumn = channel === "sheet" ? "sheet_status" : "telegram_status";
  const errorColumn = channel === "sheet" ? "sheet_error" : "telegram_error";
  const attemptsColumn = channel === "sheet" ? "sheet_attempts" : "telegram_attempts";

  db.prepare(
    `UPDATE lead_delivery_status
     SET updated_at = ?, ${statusColumn} = ?, ${errorColumn} = ?, ${attemptsColumn} = COALESCE(${attemptsColumn}, 0) + 1
     WHERE lead_id = ?`
  ).run(now, status, String(error || "").slice(0, 2000), id);

  return getLeadDeliveryStatus(id);
}

export async function getLeadDeliveryStatus(leadId: string): Promise<LeadDeliveryStatus> {
  const id = normalizeLeadId(leadId);
  const row = db.prepare("SELECT * FROM lead_delivery_status WHERE lead_id = ?").get(id) as any;

  return {
    leadId: id,
    sheetStatus: normalizeStatus(row?.sheet_status),
    sheetError: String(row?.sheet_error || "").trim() || undefined,
    sheetAttempts: Number(row?.sheet_attempts || 0),
    telegramStatus: normalizeStatus(row?.telegram_status),
    telegramError: String(row?.telegram_error || "").trim() || undefined,
    telegramAttempts: Number(row?.telegram_attempts || 0),
    updatedAt: String(row?.updated_at || "").trim() || undefined
  };
}

export async function listLeadsNeedingRetry(limit = 50): Promise<LeadDeliveryStatus[]> {
  const rows = db
    .prepare(
      `SELECT * FROM lead_delivery_status
       WHERE sheet_status = 'failed' OR telegram_status = 'failed'
       ORDER BY updated_at ASC
       LIMIT ?`
    )
    .all(Math.max(1, Math.min(Number(limit) || 50, 200))) as any[];

  return rows.map((row) => ({
    leadId: String(row?.lead_id || "").trim(),
    sheetStatus: normalizeStatus(row?.sheet_status),
    sheetError: String(row?.sheet_error || "").trim() || undefined,
    sheetAttempts: Number(row?.sheet_attempts || 0),
    telegramStatus: normalizeStatus(row?.telegram_status),
    telegramError: String(row?.telegram_error || "").trim() || undefined,
    telegramAttempts: Number(row?.telegram_attempts || 0),
    updatedAt: String(row?.updated_at || "").trim() || undefined
  }));
}

function normalizeLeadId(value: string): string {
  const id = String(value || "").trim();

  if (!id) {
    throw new Error("leadId is required");
  }

  return id;
}

function normalizeStatus(value: unknown): LeadDeliveryChannelStatus {
  const status = String(value || "pending").trim();
  return status === "sent" || status === "failed" || status === "skipped" ? status : "pending";
}
