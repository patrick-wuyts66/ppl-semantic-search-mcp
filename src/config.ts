// All settings in one place.
//
// Each value can be overridden with an environment variable, so we never have
// to edit code to change a setting. Example (PowerShell):
//   $env:MIN_SCORE = "0.6"; npm run search -- "..."

import { fileURLToPath } from "node:url";
import path from "node:path";

// Folder that contains package.json, whatever folder the command is run from.
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const config = {
  // The question bank (a copy of the OneDrive file, committed in the repo).
  sourceFile: process.env.SOURCE_FILE ?? path.join(PROJECT_ROOT, "data", "questions_PPL_AS.json"),

  // The SQLite databases built by the indexer. Two files, one per index:
  // "question + answer" (the main one) and "question only" (the experiment).
  dbPath: process.env.DB_PATH ?? path.join(PROJECT_ROOT, "db", "ppl.db"),
  dbPathQuestionOnly: process.env.DB_PATH_QUESTION_ONLY ?? path.join(PROJECT_ROOT, "db", "ppl-question-only.db"),

  // History of indexing runs, one JSON object per line. Committed to git.
  runLogFile: process.env.RUN_LOG_FILE ?? path.join(PROJECT_ROOT, "logs", "index-runs.jsonl"),

  // Ollama, running locally. 127.0.0.1 = this PC only, never the internet.
  ollamaUrl: process.env.OLLAMA_URL ?? "http://127.0.0.1:11434",
  embeddingModel: process.env.EMBEDDING_MODEL ?? "bge-m3",
  embeddingDimensions: 1024, // fixed by the bge-m3 model, not a free choice

  // How many texts we send to Ollama in one HTTP call.
  embedBatchSize: Number(process.env.EMBED_BATCH_SIZE ?? 32),

  // Search results below this cosine similarity are dropped. 0.55 chosen on
  // 2026-12-18 from the eval (37 queries): see requirements §8.1.
  minScore: Number(process.env.MIN_SCORE ?? 0.55),

  // "vector" (version 1) or "hybrid" (vector + FTS5 keywords, requirements
  // §9.1, experimental). Set SEARCH_MODE=hybrid to try it.
  searchMode: (process.env.SEARCH_MODE === "hybrid" ? "hybrid" : "vector") as "vector" | "hybrid",
  // In hybrid mode, how much the keyword list counts in the fusion compared
  // with the vector list (1 = as much).
  keywordWeight: Number(process.env.KEYWORD_WEIGHT ?? 1),
};
