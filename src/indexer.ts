// The indexer (requirements §7). Run with:
//   npm run index                  -> db/ppl.db                (question + answer)
//   npm run index:question-only    -> db/ppl-question-only.db  (question only)
//
// Steps:
//   1. read the JSON file
//   2. turn each raw entry into a named record (skip and report bad ones)
//   3. build the text to embed for each record
//   4. send the texts to Ollama in batches, get one vector per text
//   5. write records + vectors into a fresh SQLite database
//   6. print a summary and save the run's metadata (logs/ + index_info table)

import fs from "node:fs";
import os from "node:os";
import { config, PROJECT_ROOT } from "./config.js";
import { loadRecords, textToEmbed, type RawEntry } from "./records.js";
import { OllamaEmbedder } from "./ollama-embedder.js";
import { openDatabase, recreateSchema, insertRecords, rebuildKeywordIndex, writeIndexInfo } from "./sqlite-store.js";
import { appendRunLog, gitCommit, ollamaInfo, sha256OfFile } from "./run-info.js";

/** Milliseconds since `start`, rounded. performance.now() is a precise clock. */
const since = (start: number) => Math.round(performance.now() - start);

const questionOnly = process.argv.includes("--question-only");
const dbFile = questionOnly ? config.dbPathQuestionOnly : config.dbPath;

// Filled in as the run goes, saved at the end whether it succeeds or fails.
const run: Record<string, unknown> = {
  started_at: new Date().toISOString(),
  status: "running",
  index_type: questionOnly ? "question-only" : "question+answer",
  database: dbFile,
  source_file: config.sourceFile,
  embedding_model: config.embeddingModel,
  embedding_dimensions: config.embeddingDimensions,
  embed_batch_size: config.embedBatchSize,
  git_commit: gitCommit(PROJECT_ROOT),
  node_version: process.version,
  cpu: os.cpus()[0]?.model.trim() ?? null,
};
const timings_ms: Record<string, number> = {};

async function main(): Promise<void> {
  const startAll = performance.now();
  console.log(`Index type : ${run.index_type}`);
  console.log(`Source     : ${config.sourceFile}`);
  console.log(`Database   : ${dbFile}`);

  // 1-3. Read, convert, build texts. readFileSync only reads: the source
  //      file is never written.
  let t = performance.now();
  run.source_sha256 = sha256OfFile(config.sourceFile);
  const raw = JSON.parse(fs.readFileSync(config.sourceFile, "utf8")) as RawEntry[];

  const { records, skipped } = loadRecords(raw);
  const texts = records.map((r) => textToEmbed(r, questionOnly));
  timings_ms.read_and_convert = since(t);

  run.records_read = raw.length;
  run.records_indexed = records.length;
  run.records_fr = records.filter((r) => r.language === "fr").length;
  run.records_en = records.length - (run.records_fr as number);
  run.records_skipped = skipped.length;
  run.skipped = skipped;
  run.embedded_chars = texts.reduce((sum, s) => sum + s.length, 0);

  // 4. Embed in batches. We collect all vectors before touching the database,
  //    so a failure halfway (e.g. Ollama stops) leaves the old database intact.
  const embedder = new OllamaEmbedder(config.ollamaUrl, config.embeddingModel, config.embeddingDimensions);
  const vectors: number[][] = [];
  const batchTimes: number[] = [];
  t = performance.now();
  for (let start = 0; start < texts.length; start += config.embedBatchSize) {
    const tb = performance.now();
    vectors.push(...(await embedder.embed(texts.slice(start, start + config.embedBatchSize))));
    batchTimes.push(since(tb));
    process.stdout.write(`\rEmbedding  : ${vectors.length} / ${texts.length}`);
  }
  process.stdout.write("\n");
  timings_ms.embed = since(t);
  // The first batch includes loading the model into memory, so we keep it apart.
  timings_ms.embed_first_batch = batchTimes[0] ?? 0;
  timings_ms.embed_batch_avg = Math.round(batchTimes.slice(1).reduce((a, b) => a + b, 0) / Math.max(1, batchTimes.length - 1));
  run.embed_batches = batchTimes.length;
  run.texts_per_second = Math.round((texts.length / timings_ms.embed) * 1000 * 10) / 10;
  // Asked right after embedding, while the model is still loaded in memory.
  Object.assign(run, await ollamaInfo(config.ollamaUrl, config.embeddingModel));

  // 5. Store, from scratch.
  t = performance.now();
  const db = openDatabase(dbFile);
  recreateSchema(db, config.embeddingDimensions);
  insertRecords(db, records, texts, vectors);
  rebuildKeywordIndex(db); // FTS5 table for the hybrid experiment (§9.1), a few seconds
  run.sqlite_version = (db.prepare("select sqlite_version() v").get() as { v: string }).v;
  run.sqlite_vec_version = (db.prepare("select vec_version() v").get() as { v: string }).v;
  timings_ms.write_db = since(t);

  timings_ms.total = since(startAll);
  run.status = "ok";
  run.finished_at = new Date().toISOString();
  run.timings_ms = timings_ms;
  writeIndexInfo(db, run);
  db.close();
  run.database_bytes = fs.statSync(dbFile).size;

  // 6. Summary.
  console.log("\n--- Summary ---");
  console.log(`Records read    : ${run.records_read}`);
  console.log(`Records indexed : ${run.records_indexed} (fr ${run.records_fr}, en ${run.records_en})`);
  console.log(`Records skipped : ${skipped.length}`);
  for (const s of skipped) console.log(`  - ${s}`);
  console.log(`Embedding       : ${(timings_ms.embed / 1000).toFixed(1)} s, ${run.texts_per_second} texts/s`);
  console.log(`Writing the DB  : ${(timings_ms.write_db / 1000).toFixed(1)} s`);
  console.log(`Time taken      : ${(timings_ms.total / 1000).toFixed(1)} s`);
  console.log(`Run logged in   : ${config.runLogFile}`);
}

main()
  .catch((err: unknown) => {
    run.status = "failed";
    run.error = err instanceof Error ? err.message : String(err);
    run.finished_at = new Date().toISOString();
    run.timings_ms = timings_ms;
    console.error(`\nIndexing failed: ${run.error}`);
    process.exitCode = 1;
  })
  .finally(() => appendRunLog(config.runLogFile, run));
