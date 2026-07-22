import { config } from "./config.ts";
import type { CatalogProduct } from "./chat-types.ts";

type PriceCandidate = {
  source: string;
  value: number;
  unit: string;
  currency: string;
  currencyExplicit: boolean;
  context: string;
};

type LivePriceCacheEntry = {
  expiresAt: number;
  product: CatalogProduct;
};

const livePriceCache = new Map<string, LivePriceCacheEntry>();

export async function enrichProductsWithLivePricing(products: CatalogProduct[]): Promise<CatalogProduct[]> {
  const list = Array.isArray(products) ? products : [];

  if (!config.livePriceCheckEnabled || list.length === 0) {
    return list;
  }

  const maxProducts = Math.max(1, config.livePriceMaxProducts);
  const enriched = await Promise.all(
    list.map((product, index) =>
      index < maxProducts ? enrichProductWithLivePricing(product) : Promise.resolve(product)
    )
  );

  return enriched;
}

export async function enrichProductWithLivePricing(product: CatalogProduct | null | undefined): Promise<CatalogProduct | null> {
  if (!product) {
    return null;
  }

  if (!config.livePriceCheckEnabled) {
    return product;
  }

  const url = String(product.url || "").trim();
  if (!url) {
    return product;
  }

  const cached = livePriceCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return mergeLivePricing(product, cached.product);
  }

  try {
    const html = await fetchText(url, config.livePriceTimeoutMs);
    const extracted = extractLivePricing(html, product);

    if (!Number.isFinite(extracted.value) || extracted.value <= 0) {
      return product;
    }

    const enriched = applyLivePricing(product, extracted.value, extracted.unit, extracted.currency);
    livePriceCache.set(url, {
      expiresAt: Date.now() + config.livePriceCacheTtlMs,
      product: enriched
    });
    return enriched;
  } catch (error) {
    console.warn("[live-price]", error instanceof Error ? error.message : String(error));
    return product;
  }
}

function mergeLivePricing(baseProduct: CatalogProduct, liveProduct: CatalogProduct): CatalogProduct {
  return {
    ...baseProduct,
    priceFrom: liveProduct.priceFrom || baseProduct.priceFrom,
    priceFromValue: liveProduct.priceFromValue ?? baseProduct.priceFromValue,
    unit: liveProduct.unit || baseProduct.unit,
    pricing: {
      ...(baseProduct.pricing || {}),
      ...(liveProduct.pricing || {})
    }
  };
}

function applyLivePricing(product: CatalogProduct, value: number, unit: string, currency: string): CatalogProduct {
  const normalizedUnit = normalizeUnit(unit || product.unit);
  const normalizedCurrency = normalizeCurrency(currency || product.pricing?.currency || "RUB");
  const priceText = formatPrice(value, normalizedUnit, normalizedCurrency);

  return {
    ...product,
    priceFromValue: value,
    priceFrom: priceText,
    unit: normalizedUnit || product.unit,
    pricing: {
      ...(product.pricing || {}),
      from: value,
      fromText: priceText,
      unit: normalizedUnit || product.unit,
      currency: normalizedCurrency,
      approximate: false
    }
  };
}

function extractLivePricing(html: string, product: CatalogProduct): { value: number | null; unit: string; currency: string } {
  const candidates = collectPriceCandidates(html)
    .filter((candidate) => Number.isFinite(candidate.value) && candidate.value > 0)
    .filter((candidate) => candidate.value < 1000000)
    .filter((candidate) => !isSuspiciousRubCandidate(candidate))
    .filter((candidate) => !isImplausibleLivePriceCandidate(product, candidate));
  const preferred = preferRubCandidates(candidates);
  const selected = selectProductLevelCandidate(product, preferred);

  return {
    value: selected?.value || null,
    unit: selected?.unit || String(product.unit || "").trim(),
    currency: selected?.currency || "RUB"
  };
}

function collectPriceCandidates(html: string): PriceCandidate[] {
  const candidates: PriceCandidate[] = [];
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];

  for (const [, attributes, content] of scripts) {
    if (/application\/ld\+json/i.test(attributes || "")) {
      collectJsonCandidates(content, "jsonld", candidates);
      continue;
    }

    if (content && /"(?:price|amount|editions|offers|sku|variants?)"/i.test(content)) {
      collectJsonCandidates(content, "script-json", candidates);
      collectRegexCandidates(content, "script-regex", candidates);
    }
  }

  collectTildaDomCandidates(html, candidates);
  collectRegexCandidates(html, "html-regex", candidates);
  return dedupeCandidates(candidates);
}

function collectJsonCandidates(content: string, source: string, candidates: PriceCandidate[]): void {
  for (const jsonText of extractJsonBlocks(content)) {
    const parsed = safeJsonParse(jsonText);
    if (parsed !== null) {
      collectCandidatesFromValue(parsed, source, candidates);
    }
  }
}

function collectCandidatesFromValue(
  value: unknown,
  source: string,
  candidates: PriceCandidate[],
  breadcrumb: string[] = []
): void {
  if (!value || typeof value !== "object") {
    return;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      collectCandidatesFromValue(entry, source, candidates, breadcrumb);
    }
    return;
  }

  const record = value as Record<string, unknown>;
  const priceValue = firstFiniteNumber(
    record.price,
    record.lowPrice,
    record.highPrice,
    record.amount,
    record.salePrice,
    record.actualPrice,
    record.sale_price,
    record.priceValue
  );

  if (priceValue) {
    const context = [
      record.unitCode,
      record.priceCurrency,
      record.currency,
      record.currencyCode,
      record.unit,
      record.title,
      record.name,
      record.sku,
      breadcrumb.join(" ")
    ]
      .filter(Boolean)
      .join(" ");

    candidates.push({
      source,
      value: priceValue,
      unit: inferUnitFromText(context),
      currency: normalizeCurrency(String(record.priceCurrency || record.currency || record.currencyCode || inferCurrencyFromText(context))),
      currencyExplicit: Boolean(record.priceCurrency || record.currency || record.currencyCode),
      context: stringifySnippet(record)
    });
  }

  for (const [key, entry] of Object.entries(record)) {
    collectCandidatesFromValue(entry, source, candidates, [...breadcrumb, key]);
  }
}

function collectRegexCandidates(content: string, source: string, candidates: PriceCandidate[]): void {
  const patterns = [
    /"(?:price|lowPrice|highPrice|amount|sale_price|priceValue)"\s*:\s*"?([0-9]+(?:[.,][0-9]+)?)"?/gi,
    /(?:data-price|data-product-price(?:-def)?|data-edition-price)\s*=\s*"([0-9]+(?:[.,][0-9]+)?)"/gi,
    /(?:^|[>"'\s])([0-9][0-9\s]{1,8}(?:[.,][0-9]+)?)\s*(?:₽|руб(?:\.|ля|лей)?)/gi
  ];

  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      const priceValue = parseNumber(match[1]);
      if (!priceValue) {
        continue;
      }

      const start = Math.max(0, (match.index || 0) - 180);
      const end = Math.min(content.length, (match.index || 0) + match[0].length + 180);
      const context = content.slice(start, end);
      candidates.push({
        source,
        value: priceValue,
        unit: inferUnitFromText(context),
        currency: inferCurrencyFromText(context),
        currencyExplicit: /(?:₽|руб(?:\.|ля|лей)?)/i.test(match[0]),
        context
      });
    }
  }
}

function collectTildaDomCandidates(html: string, candidates: PriceCandidate[]): void {
  const cardPattern =
    /<(?:div|article|li|section)\b[^>]*class\s*=\s*"[^"]*(?:t-store__card|t-storegrid__card|t-store__prod-snippet|js-product|t-card|t776__col)[^"]*"[^>]*>[\s\S]*?<\/(?:div|article|li|section)>/gi;

  for (const match of html.matchAll(cardPattern)) {
    const fragment = match[0];
    const text = stripHtml(fragment);
    if (!text || text.length < 3) {
      continue;
    }

    const priceValue = firstFiniteNumber(
      ...collectFragmentPriceValues(fragment),
      extractRubTextPrice(text)
    );

    if (!priceValue) {
      continue;
    }

    const context = [
      extractAttributeValue(fragment, "href"),
      extractAttributeValue(fragment, "data-product-gen-uid"),
      extractAttributeValue(fragment, "data-product-lid"),
      text
    ]
      .filter(Boolean)
      .join(" ");

    candidates.push({
      source: "tilda-dom",
      value: priceValue,
      unit: inferUnitFromText(context),
      currency: normalizeCurrency(inferCurrencyFromText(context) || "RUB"),
      currencyExplicit: /(?:₽|руб(?:\.|ля|лей)?|pricecurrency|currency)/i.test(fragment),
      context
    });
  }
}

function selectProductLevelCandidate(product: CatalogProduct, candidates: PriceCandidate[]): PriceCandidate | null {
  if (candidates.length === 0) {
    return null;
  }

  const productName = normalizeText(product.name);
  const urlSlug = normalizeText(product.slug || product.url || "");
  const preferredUnit = normalizeUnit(product.unit);
  const scored = candidates
    .map((candidate) => ({
      ...candidate,
      score: scoreProductCandidate(candidate, { productName, urlSlug, preferredUnit })
    }))
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }

      return right.value - left.value;
    });

  return scored[0] || null;
}

function scoreProductCandidate(
  candidate: PriceCandidate,
  profile: { productName: string; urlSlug: string; preferredUnit: string }
): number {
  const context = normalizeText(candidate.context);
  let score = 0;

  if (candidate.source === "jsonld") {
    score += 4;
  } else if (candidate.source === "script-json") {
    score += 3;
  } else if (candidate.source === "tilda-dom") {
    score += 3;
  } else {
    score += 1;
  }

  if (profile.productName && context.includes(profile.productName)) {
    score += 4;
  }

  if (profile.urlSlug && context.includes(profile.urlSlug)) {
    score += 2;
  }

  if (candidate.currency === "RUB") {
    score += 6;
  }

  if (profile.preferredUnit && candidate.unit === profile.preferredUnit) {
    score += 3;
  }

  if (candidate.unit === "фут2") {
    score += 2;
  }

  return score;
}

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; OzelifPriceRuntime/1.0; +https://ozelifkoja.ru/)"
      },
      redirect: "follow",
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`${url}: HTTP ${response.status}`);
    }

    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

function preferRubCandidates(candidates: PriceCandidate[]): PriceCandidate[] {
  const rub = candidates.filter((candidate) => candidate.currency === "RUB");
  return rub.length > 0 ? rub : candidates;
}

function isSuspiciousRubCandidate(candidate: PriceCandidate): boolean {
  return candidate.currency === "RUB" && candidate.value > 0 && candidate.value < 1;
}

function isImplausibleLivePriceCandidate(product: CatalogProduct, candidate: PriceCandidate): boolean {
  if (!candidate || !Number.isFinite(candidate.value) || candidate.value <= 0) {
    return true;
  }

  if (!candidate.currencyExplicit && candidate.value < 1) {
    return true;
  }

  const baseValue = Number(product?.pricing?.from ?? product?.priceFromValue);
  if (!Number.isFinite(baseValue) || baseValue <= 0) {
    return false;
  }

  const candidateUnit = normalizeUnit(candidate.unit);
  const productUnit = normalizeUnit(product?.pricing?.unit || product?.unit);
  const comparableUnit = !candidateUnit || !productUnit || candidateUnit === productUnit;

  if (!comparableUnit || candidate.currencyExplicit) {
    return false;
  }

  const ratio = candidate.value / baseValue;
  return ratio < 0.1 || ratio > 10;
}

function dedupeCandidates(candidates: PriceCandidate[]): PriceCandidate[] {
  const unique = new Map<string, PriceCandidate>();

  for (const candidate of candidates) {
    const normalizedContext = normalizeText(candidate.context).slice(0, 180);
    const key = [
      candidate.source,
      candidate.value,
      normalizeUnit(candidate.unit),
      normalizeCurrency(candidate.currency),
      normalizedContext
    ].join(":");

    if (!unique.has(key)) {
      unique.set(key, {
        ...candidate,
        unit: normalizeUnit(candidate.unit),
        currency: normalizeCurrency(candidate.currency),
        context: normalizedContext
      });
    }
  }

  return [...unique.values()];
}

function extractJsonBlocks(content: string): string[] {
  const blocks: string[] = [];
  const startChars = new Set(["{", "["]);

  for (let index = 0; index < content.length; index += 1) {
    const start = content[index];
    if (!startChars.has(start)) {
      continue;
    }

    const closing = start === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let cursor = index; cursor < content.length; cursor += 1) {
      const char = content[cursor];

      if (escaped) {
        escaped = false;
        continue;
      }

      if (char === "\\") {
        escaped = true;
        continue;
      }

      if (char === '"') {
        inString = !inString;
        continue;
      }

      if (inString) {
        continue;
      }

      if (char === start) {
        depth += 1;
      } else if (char === closing) {
        depth -= 1;
        if (depth === 0) {
          blocks.push(content.slice(index, cursor + 1));
          index = cursor;
          break;
        }
      }
    }
  }

  return blocks;
}

function safeJsonParse(input: string): unknown | null {
  try {
    return JSON.parse(input);
  } catch {
    return null;
  }
}

function stripHtml(input: string): string {
  return input
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function extractAttributeValue(fragment: string, attribute: string): string {
  const escaped = escapeRegExp(attribute);
  const match = new RegExp(`${escaped}\\s*=\\s*"([^"]+)"`, "i").exec(fragment);
  return match?.[1]?.trim() || "";
}

function collectFragmentPriceValues(fragment: string): Array<number | null> {
  const values: Array<number | null> = [];
  const patterns = [
    /(?:data-price|data-product-price(?:-def)?|data-edition-price)\s*=\s*"([0-9]+(?:[.,][0-9]+)?)"/gi,
    /"(?:price|lowPrice|highPrice|amount|sale_price|salePrice|actualPrice|priceValue)"\s*:\s*"?([0-9]+(?:[.,][0-9]+)?)"?/gi
  ];

  for (const pattern of patterns) {
    for (const match of fragment.matchAll(pattern)) {
      values.push(parseNumber(match[1]));
    }
  }

  return values;
}

function extractRubTextPrice(text: string): number | null {
  const match = /([0-9][0-9\s]{1,8}(?:[.,][0-9]+)?)\s*(?:₽|руб(?:\.|ля|лей)?)/i.exec(text);
  return parseNumber(match?.[1]);
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stringifySnippet(value: unknown): string {
  try {
    return JSON.stringify(value).slice(0, 500);
  } catch {
    return "";
  }
}

function inferUnitFromText(input: string): string {
  const text = normalizeText(input);

  if (!text) {
    return "";
  }

  if (text.includes("дм2") || text.includes("дм 2") || text.includes("dm2")) {
    return "дм2";
  }

  if (
    text.includes("фут2") ||
    text.includes("фут 2") ||
    text.includes("ft2") ||
    text.includes("sqft") ||
    /\bft\b/.test(text)
  ) {
    return "фут2";
  }

  if (text.includes("м2") || text.includes("m2")) {
    return "м2";
  }

  if (text.includes("pce") || text.includes("шт")) {
    return "шт";
  }

  return "";
}

function inferCurrencyFromText(input: string): string {
  const text = String(input || "").toLowerCase();

  if (text.includes("₽") || text.includes("руб") || text.includes("\"rub\"") || text.includes("pricecurrency")) {
    return "RUB";
  }

  return "";
}

function parseNumber(input: unknown): number | null {
  const value = String(input || "")
    .replace(/\s+/g, "")
    .replace(",", ".");
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function firstFiniteNumber(...values: unknown[]): number | null {
  for (const value of values) {
    const parsed = parseNumber(value);
    if (parsed) {
      return parsed;
    }
  }

  return null;
}

function normalizeText(input: unknown): string {
  return String(input || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeUnit(input: unknown): string {
  const unit = normalizeText(input);

  if (!unit) {
    return "";
  }

  if (unit === "ft" || unit === "ft2" || unit === "sqft" || unit === "фут" || unit === "фут2") {
    return "фут2";
  }

  if (unit === "m2" || unit === "м2") {
    return "м2";
  }

  if (unit === "dm2" || unit === "дм2") {
    return "дм2";
  }

  if (unit === "pce" || unit === "шт") {
    return "шт";
  }

  return String(input || "").trim();
}

function normalizeCurrency(input: unknown): string {
  const currency = String(input || "").trim().toUpperCase();

  if (currency === "RUB" || currency === "RUR" || currency === "₽" || currency === "РУБ") {
    return "RUB";
  }

  return currency;
}

function formatPrice(value: number, unit: string, currency: string): string {
  const amount = Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2))).replace(/\.00$/, "");
  const currencyLabel = normalizeCurrency(currency) === "RUB" ? "руб." : currency || "руб.";
  const unitLabel = normalizeUnit(unit);
  return ["от", amount, currencyLabel, unitLabel ? `/ ${unitLabel}` : ""].filter(Boolean).join(" ").trim();
}
