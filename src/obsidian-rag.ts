import { promises as fs } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { config } from "./config.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");
const knowledgeDir = path.resolve(projectRoot, "knowledge");
const indexPath = path.resolve(projectRoot, "data/obsidian-index.json");
const INDEX_CACHE_TTL_MS = 5 * 60 * 1000;

type ObsidianChunk = {
  id: string;
  title: string;
  tags: string[];
  source: string;
  text: string;
  embedding?: number[];
};

type ObsidianIndex = {
  generatedAt: string;
  embeddingModel: string;
  chunks: ObsidianChunk[];
};

let cachedIndex:
  | {
      index: ObsidianIndex;
      loadedAt: number;
      mtimeMs: number;
    }
  | null = null;

export async function getObsidianKnowledgeContext(
  query: string,
  options: { queryEmbedding?: number[] } = {}
): Promise<string> {
  const index = await readIndex();
  const normalizedQuery = normalize(query);

  if (!normalizedQuery || !index.chunks.length) {
    return "";
  }

  const scored = index.chunks
    .map((chunk) => ({
      chunk,
      score: scoreChunk(chunk, normalizedQuery, options.queryEmbedding)
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((item) => item.chunk);

  if (!scored.length) {
    return "";
  }

  return scored
    .map((chunk) =>
      [
        `- [${chunk.title}] (${chunk.source})`,
        chunk.tags.length ? `теги: ${chunk.tags.join(", ")}` : "",
        chunk.text
      ]
        .filter(Boolean)
        .join("\n")
    )
    .join("\n\n");
}

export async function rebuildObsidianKnowledgeIndex(): Promise<{
  chunks: number;
  withEmbeddings: number;
  outputPath: string;
}> {
  const files = await listMarkdownFiles(knowledgeDir);
  const chunks: ObsidianChunk[] = [];

  for (const filePath of files) {
    const relativePath = path.relative(projectRoot, filePath);
    const raw = await fs.readFile(filePath, "utf8");
    const { meta, body } = parseFrontmatter(raw);
    const title = String(meta.title || path.basename(filePath, ".md")).trim();
    const tags = parseTags(meta.tags);
    const textChunks = splitTextIntoChunks(body, 1400);

    for (let index = 0; index < textChunks.length; index += 1) {
      const text = textChunks[index];
      const id = `${relativePath}#${index + 1}`;
      const chunk: ObsidianChunk = {
        id,
        title,
        tags,
        source: relativePath,
        text
      };

      if (config.openAiApiKey) {
        const embedding = await createEmbeddingForText(text).catch(() => null);
        if (embedding?.length) {
          chunk.embedding = embedding;
        }
      }

      chunks.push(chunk);
    }
  }

  const index: ObsidianIndex = {
    generatedAt: new Date().toISOString(),
    embeddingModel: config.openAiEmbeddingModel,
    chunks
  };

  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  await fs.writeFile(indexPath, JSON.stringify(index, null, 2), "utf8");

  return {
    chunks: chunks.length,
    withEmbeddings: chunks.filter((chunk) => Array.isArray(chunk.embedding) && chunk.embedding.length > 0)
      .length,
    outputPath: indexPath
  };
}

async function readIndex(): Promise<ObsidianIndex> {
  try {
    const stat = await fs.stat(indexPath);
    const now = Date.now();

    if (
      cachedIndex &&
      now - cachedIndex.loadedAt < INDEX_CACHE_TTL_MS &&
      cachedIndex.mtimeMs === stat.mtimeMs
    ) {
      return cachedIndex.index;
    }

    const raw = await fs.readFile(indexPath, "utf8");
    const parsed = JSON.parse(raw) as ObsidianIndex;
    const index = {
      generatedAt: String(parsed.generatedAt || ""),
      embeddingModel: String(parsed.embeddingModel || ""),
      chunks: Array.isArray(parsed.chunks) ? parsed.chunks : []
    };

    cachedIndex = {
      index,
      loadedAt: now,
      mtimeMs: stat.mtimeMs
    };

    return index;
  } catch (error) {
    console.warn("[obsidian-rag]", error instanceof Error ? error.message : String(error));
    cachedIndex = null;
    return {
      generatedAt: "",
      embeddingModel: "",
      chunks: []
    };
  }
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const files: string[] = [];

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await listMarkdownFiles(fullPath)));
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        files.push(fullPath);
      }
    }

    return files;
  } catch {
    return [];
  }
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const text = String(raw || "");
  if (!text.startsWith("---\n")) {
    return { meta: {}, body: text };
  }

  const endIndex = text.indexOf("\n---\n", 4);
  if (endIndex < 0) {
    return { meta: {}, body: text };
  }

  const metaBlock = text.slice(4, endIndex);
  const body = text.slice(endIndex + 5).trim();
  const meta: Record<string, string> = {};

  for (const line of metaBlock.split(/\r?\n/)) {
    const sep = line.indexOf(":");
    if (sep <= 0) {
      continue;
    }
    const key = line.slice(0, sep).trim();
    const value = line.slice(sep + 1).trim();
    if (key) {
      meta[key] = value;
    }
  }

  return { meta, body };
}

function parseTags(raw: string): string[] {
  const text = String(raw || "").trim();
  if (!text) {
    return [];
  }

  return text
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((item) => item.replace(/^["']|["']$/g, "").trim())
    .filter(Boolean);
}

function splitTextIntoChunks(text: string, maxLength: number): string[] {
  const normalized = String(text || "").replace(/\r/g, "").trim();
  if (!normalized) {
    return [];
  }

  const paragraphs = normalized.split(/\n{2,}/).map((item) => item.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  for (const paragraph of paragraphs) {
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length <= maxLength) {
      current = candidate;
      continue;
    }

    if (current) {
      chunks.push(current);
      current = "";
    }

    if (paragraph.length <= maxLength) {
      current = paragraph;
      continue;
    }

    for (let start = 0; start < paragraph.length; start += maxLength) {
      chunks.push(paragraph.slice(start, start + maxLength));
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

function scoreChunk(chunk: ObsidianChunk, normalizedQuery: string, queryEmbedding?: number[]): number {
  const haystack = normalize(`${chunk.title} ${chunk.tags.join(" ")} ${chunk.text}`);
  const queryTokens = normalizedQuery.split(" ").filter((token) => token.length >= 2);
  let score = 0;

  for (const token of queryTokens) {
    if (haystack.includes(token)) {
      score += token.length >= 5 ? 4 : 2;
    }
  }

  if (Array.isArray(queryEmbedding) && Array.isArray(chunk.embedding) && chunk.embedding.length) {
    score += cosineSimilarity(queryEmbedding, chunk.embedding) * 12;
  }

  return score;
}

function normalize(value: string): string {
  return String(value || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cosineSimilarity(left: number[], right: number[]): number {
  const size = Math.min(left.length, right.length);
  if (!size) {
    return 0;
  }

  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;

  for (let index = 0; index < size; index += 1) {
    const a = Number(left[index]) || 0;
    const b = Number(right[index]) || 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }

  if (!leftNorm || !rightNorm) {
    return 0;
  }

  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

async function createEmbeddingForText(input: string): Promise<number[]> {
  const normalizedInput = String(input || "").trim();
  if (!normalizedInput || !config.openAiApiKey) {
    return [];
  }

  const response = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.openAiApiKey}`
    },
    body: JSON.stringify({
      model: config.openAiEmbeddingModel,
      input: normalizedInput
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenAI embeddings error ${response.status}: ${errorText}`);
  }

  const payload = (await response.json()) as {
    data?: Array<{ embedding?: number[] }>;
  };
  return Array.isArray(payload?.data?.[0]?.embedding) ? payload.data[0].embedding || [] : [];
}
