// Test CLI (requirements §9): the same search as the MCP server, without MCP.
//   npm run search -- "Que veut dire l'abréviation AIP ?"
//   npm run search -- "What is a QDR?" --limit 3
// Useful to check that everything works with the network disconnected.

import { createLocalSearch, formatMatches } from "./search.js";
import { EmbeddingServiceDownError } from "./ollama-embedder.js";
import { config } from "./config.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const limitAt = args.indexOf("--limit");
  const limit = limitAt >= 0 ? Number(args[limitAt + 1]) : undefined;
  // Everything except "--limit N" is the question. (Careful: when --limit is
  // absent, limitAt is -1, so we must not remove position limitAt + 1 = 0.)
  const query = args
    .filter((_, i) => limitAt === -1 || (i !== limitAt && i !== limitAt + 1))
    .join(" ")
    .trim();

  if (!query) {
    console.error('Usage: npm run search -- "<question>" [--limit N]');
    process.exitCode = 2;
    return;
  }

  const searcher = createLocalSearch();
  try {
    const started = performance.now();
    const matches = await searcher.search(query, limit);
    const ms = Math.round(performance.now() - started);
    console.log(formatMatches(matches));
    console.log(`\n(${matches.length} result(s), MIN_SCORE ${config.minScore}, ${ms} ms)`);
  } finally {
    searcher.close();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof EmbeddingServiceDownError || err instanceof Error ? err.message : String(err);
  console.error(`Search failed: ${message}`);
  process.exitCode = 1;
});
