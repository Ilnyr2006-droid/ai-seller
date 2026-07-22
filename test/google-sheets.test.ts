import test from "node:test";
import assert from "node:assert/strict";

import {
  buildGoogleSheetsRange,
  buildLeadSheetRow,
  normalizeGoogleServiceAccountPrivateKey
} from "../src/google-sheets.ts";

test("buildLeadSheetRow returns a stable row shape for Google Sheets", () => {
  const row = buildLeadSheetRow({
    createdAt: "2026-04-24T10:00:00.000Z",
    id: "lead-1",
    source: "Telegram bot order",
    name: "Иван",
    phone: "+79990000000",
    contact: "@ivan",
    interest: "Черная кожа для сумки",
    notes: "Количество/детали: 5 метров",
    transcript: "Клиент: нужна кожа"
  });

  assert.equal(row.length, 14);
  assert.deepEqual(row, [
    "2026-04-24T10:00:00.000Z",
    "lead-1",
    "Telegram bot order",
    "new",
    "Иван",
    "+79990000000",
    "@ivan",
    "Черная кожа для сумки",
    "5 метров",
    "",
    "",
    "Количество/детали: 5 метров",
    "Клиент: нужна кожа",
    "Интерес: Черная кожа для сумки | Телефон: +79990000000 | Контакт: @ivan"
  ]);
});

test("normalizeGoogleServiceAccountPrivateKey restores line breaks from env", () => {
  assert.equal(
    normalizeGoogleServiceAccountPrivateKey("line-1\\nline-2\\nline-3"),
    "line-1\nline-2\nline-3"
  );
});

test("buildGoogleSheetsRange defaults to columns A:N", () => {
  assert.equal(buildGoogleSheetsRange("Leads"), "Leads!A:N");
  assert.equal(buildGoogleSheetsRange("Заявки"), "Заявки!A:N");
});
