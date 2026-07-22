import { promises as fs } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rulesPath = path.resolve(__dirname, "../data/leather-usage-rules.json");

type UsageRule = {
  item?: string;
  aliases?: string[];
  ranges?: Array<{ size?: string; skins?: string }>;
  notes?: string;
};

type UsageRulesFile = {
  unitPolicy?: string;
  rules?: UsageRule[];
};

export async function getLeatherUsageContext(query: string): Promise<string> {
  const normalizedQuery = normalize(query);

  if (!normalizedQuery || !/(расход|сколько|понадоб|нужно|размер|куртк|пальто|плащ|жилет|юбк|брюк|сумк|рюкзак)/i.test(normalizedQuery)) {
    return "";
  }

  const data = await readRules();
  const rules = Array.isArray(data.rules) ? data.rules : [];
  const matched = rules.filter((rule) => {
    const aliases = [rule.item, ...(Array.isArray(rule.aliases) ? rule.aliases : [])]
      .map((item) => normalize(String(item || "")))
      .filter(Boolean);
    return aliases.some((alias) => normalizedQuery.includes(alias));
  });
  const selected = matched.length ? matched : rules.slice(0, 6);

  if (!selected.length) {
    return "";
  }

  return [
    data.unitPolicy ? `Правило единиц: ${data.unitPolicy}` : "",
    ...selected.map((rule) => formatRule(rule))
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function readRules(): Promise<UsageRulesFile> {
  try {
    return JSON.parse(await fs.readFile(rulesPath, "utf8")) as UsageRulesFile;
  } catch {
    return { rules: [] };
  }
}

function formatRule(rule: UsageRule): string {
  const ranges = Array.isArray(rule.ranges)
    ? rule.ranges.map((range) => `- ${range.size || "размер"}: ${range.skins || "уточнять"}`).join("\n")
    : "";
  return [`Изделие: ${rule.item || "не указано"}`, ranges, rule.notes ? `Примечание: ${rule.notes}` : ""]
    .filter(Boolean)
    .join("\n");
}

function normalize(value: string): string {
  return String(value || "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim();
}
