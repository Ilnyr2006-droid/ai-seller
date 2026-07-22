import crypto from "crypto";
import { config } from "./config.ts";
import { fetchWithRetry } from "./fetch-utils.ts";
import type { LeadRecord } from "./chat-types.ts";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const GOOGLE_SHEETS_BASE_URL = "https://sheets.googleapis.com/v4/spreadsheets";

let accessTokenCache: { value: string; expiresAt: number } | null = null;

export function isGoogleSheetsConfigured(): boolean {
  return Boolean(
    config.googleSheetsSpreadsheetId &&
      config.googleSheetsSheetName &&
      config.googleServiceAccountEmail &&
      config.googleServiceAccountPrivateKey
  );
}

export function normalizeGoogleServiceAccountPrivateKey(value: string): string {
  return String(value || "").replace(/\\n/g, "\n").trim();
}

export function buildGoogleSheetsRange(sheetName = config.googleSheetsSheetName): string {
  const normalizedSheetName = String(sheetName || "").trim() || "Leads";
  return `${normalizedSheetName}!A:N`;
}

export function buildLeadSheetRow(lead: LeadRecord): string[] {
  const notes = String(lead.notes || "");
  const quantity = extractFromNotes(notes, /Количество\/детали:\s*([^\n]+)/i);
  const unitPrice = extractFromNotes(notes, /Цена за единицу:\s*([^\n]+)/i);
  const totalPrice = extractFromNotes(notes, /Итого:\s*([^\n]+)/i);
  const orderStatus = "new";

  return [
    String(lead.createdAt || new Date().toISOString()),
    String(lead.id || ""),
    String(lead.source || ""),
    orderStatus,
    String(lead.name || ""),
    String(lead.phone || ""),
    String(lead.contact || ""),
    String(lead.interest || ""),
    quantity,
    unitPrice,
    totalPrice,
    String(lead.notes || ""),
    String(lead.transcript || ""),
    buildLeadSummary(lead)
  ];
}

export async function appendLeadToGoogleSheets(
  lead: LeadRecord
): Promise<{ skipped?: boolean; updatedRange?: string }> {
  if (!isGoogleSheetsConfigured()) {
    return { skipped: true };
  }

  const spreadsheetId = config.googleSheetsSpreadsheetId;
  const range = encodeURIComponent(buildGoogleSheetsRange(config.googleSheetsSheetName));
  const accessToken = await getGoogleAccessToken();
  const response = await fetchWithRetry(
    `${GOOGLE_SHEETS_BASE_URL}/${encodeURIComponent(spreadsheetId)}/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        majorDimension: "ROWS",
        values: [buildLeadSheetRow(lead)]
      }),
      timeoutMs: 10_000,
      retries: 2,
      retryDelayMs: 500
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Google Sheets API error ${response.status}: ${errorText}`);
  }

  const payload = (await response.json()) as {
    updates?: {
      updatedRange?: string;
    };
  };

  return {
    updatedRange: String(payload?.updates?.updatedRange || "")
  };
}

async function getGoogleAccessToken(): Promise<string> {
  const now = Date.now();

  if (accessTokenCache && accessTokenCache.expiresAt - 60_000 > now) {
    return accessTokenCache.value;
  }

  const issuedAtSeconds = Math.floor(now / 1000);
  const expiresAtSeconds = issuedAtSeconds + 3600;
  const assertion = buildServiceAccountAssertion({
    clientEmail: config.googleServiceAccountEmail,
    privateKey: normalizeGoogleServiceAccountPrivateKey(config.googleServiceAccountPrivateKey),
    scope: GOOGLE_SHEETS_SCOPE,
    issuedAtSeconds,
    expiresAtSeconds
  });

  const response = await fetchWithRetry(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    }),
    timeoutMs: 10_000,
    retries: 2,
    retryDelayMs: 500
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Google auth error ${response.status}: ${errorText}`);
  }

  const payload = (await response.json()) as {
    access_token?: string;
    expires_in?: number;
  };
  const accessToken = String(payload?.access_token || "").trim();

  if (!accessToken) {
    throw new Error("Google auth error: empty access token");
  }

  accessTokenCache = {
    value: accessToken,
    expiresAt: now + Math.max(60, Number(payload?.expires_in) || 3600) * 1000
  };

  return accessToken;
}

function buildServiceAccountAssertion({
  clientEmail,
  privateKey,
  scope,
  issuedAtSeconds,
  expiresAtSeconds
}: {
  clientEmail: string;
  privateKey: string;
  scope: string;
  issuedAtSeconds: number;
  expiresAtSeconds: number;
}): string {
  const header = {
    alg: "RS256",
    typ: "JWT"
  };
  const payload = {
    iss: clientEmail,
    scope,
    aud: GOOGLE_TOKEN_URL,
    exp: expiresAtSeconds,
    iat: issuedAtSeconds
  };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const unsignedToken = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(unsignedToken, "utf8"), privateKey).toString("base64");

  return `${unsignedToken}.${base64UrlEncodeBase64(signature)}`;
}

function base64UrlEncode(value: string): string {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlEncodeBase64(value: string): string {
  return String(value || "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function buildLeadSummary(lead: LeadRecord): string {
  const parts = [
    lead.interest ? `Интерес: ${lead.interest}` : "",
    lead.phone ? `Телефон: ${lead.phone}` : "",
    lead.contact ? `Контакт: ${lead.contact}` : ""
  ].filter(Boolean);

  return parts.join(" | ");
}

function extractFromNotes(notes: string, pattern: RegExp): string {
  const match = String(notes || "").match(pattern);
  return match?.[1] ? String(match[1]).trim() : "";
}
