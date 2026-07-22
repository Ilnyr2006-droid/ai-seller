import test from "node:test";
import assert from "node:assert/strict";

import { clearOrderSession, getOrderSession, saveOrderSession } from "../src/order-memory.ts";

test("order session preserves pricing and confirmation fields across save/load", async () => {
  const chatId = `test-order-memory-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  await clearOrderSession(chatId);

  const initial = {
    interest: "Zberba black",
    quantity: "50 футов",
    name: "Ильнур",
    contact: "+79991234567",
    productName: "Zberba black",
    unitPriceValue: 42.93,
    unitPriceLabel: "~42.93 руб. / фут2",
    totalPriceValue: 2146.5,
    totalPriceLabel: "~2146.5 руб.",
    suggestedAddons: ["Option A", "Option B"],
    awaitingConfirmation: true
  };

  const saved = await saveOrderSession(chatId, initial);
  assert.ok(saved);

  const loaded = await getOrderSession(chatId);
  assert.ok(loaded);
  assert.equal(loaded?.interest, initial.interest);
  assert.equal(loaded?.productName, initial.productName);
  assert.equal(loaded?.unitPriceValue, initial.unitPriceValue);
  assert.equal(loaded?.unitPriceLabel, initial.unitPriceLabel);
  assert.equal(loaded?.totalPriceValue, initial.totalPriceValue);
  assert.equal(loaded?.totalPriceLabel, initial.totalPriceLabel);
  assert.deepEqual(loaded?.suggestedAddons, initial.suggestedAddons);
  assert.equal(loaded?.awaitingConfirmation, true);

  await saveOrderSession(chatId, loaded!);
  const loadedAgain = await getOrderSession(chatId);
  assert.equal(loadedAgain?.awaitingConfirmation, true);
  assert.equal(loadedAgain?.unitPriceLabel, initial.unitPriceLabel);
  assert.equal(loadedAgain?.totalPriceLabel, initial.totalPriceLabel);

  await clearOrderSession(chatId);
});
