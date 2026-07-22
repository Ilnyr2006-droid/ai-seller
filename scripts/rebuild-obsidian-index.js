import { rebuildObsidianKnowledgeIndex } from "../src/obsidian-rag.ts";

async function main() {
  const result = await rebuildObsidianKnowledgeIndex();
  console.log(
    JSON.stringify(
      {
        ok: true,
        chunks: result.chunks,
        withEmbeddings: result.withEmbeddings,
        outputPath: result.outputPath
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error("[rag:reindex]", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
