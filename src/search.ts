// Version 1 wiring of the search (requirements §8.1): Ollama for embeddings,
// the SQLite file for vectors. Used by the CLI and the local MCP server.
//
// The search logic and the formatting live in src/shared/, so that the
// Cloudflare Worker (version 2) runs exactly the same code with other
// implementations of Embedder and VectorStore.

import { config } from "./config.js";
import { OllamaEmbedder } from "./ollama-embedder.js";
import { openDatabase, SqliteVectorStore } from "./sqlite-store.js";
import { makeSearcher, type Searcher } from "./shared/search-core.js";
import fs from "node:fs";

export { formatMatches, makeSearcher, type Searcher } from "./shared/search-core.js";
export { clampLimit, DEFAULT_LIMIT, MAX_LIMIT } from "./shared/tool-definition.js";

/** Version 1 wiring: Ollama for embeddings, the SQLite file for vectors. */
export function createLocalSearch(dbFile = config.dbPath): Searcher {
  if (!fs.existsSync(dbFile)) {
    throw new Error(`Database not found: ${dbFile}. Run "npm run index" first.`);
  }
  const db = openDatabase(dbFile);

  // Safety check: a query vector is only comparable with the stored vectors if
  // both come from the same model. The indexer recorded its model in index_info.
  const row = db.prepare("SELECT value FROM index_info WHERE key = 'embedding_model'").get() as
    | { value: string }
    | undefined;
  if (row && row.value !== config.embeddingModel) {
    db.close();
    throw new Error(`The index was built with "${row.value}" but the search uses "${config.embeddingModel}".`);
  }

  const embedder = new OllamaEmbedder(config.ollamaUrl, config.embeddingModel, config.embeddingDimensions);
  const store = new SqliteVectorStore(db, config.keywordWeight);
  return makeSearcher(embedder, store, config.minScore, () => db.close(), config.searchMode);
}
