// Version 2, phase 1: puts the question bank in the cloud (requirements-v2.md §5).
// Runs on the PC:   npm run cloud:upload            (reuses cached vectors)
//                   npm run cloud:upload -- --fresh (re-computes them)
//
// Steps:
//   1. read and convert the JSON file (same code as version 1)
//   2. compute the vectors with Workers AI, in batches; cache them on disk
//   3. send the vectors to Vectorize (upsert = insert or replace, so a
//      re-run never creates duplicates)
//   4. write the records to D1, through Wrangler
//   5. wait until Vectorize has processed every change (it is asynchronous)
//   6. check the counts, and log the run in logs/cloud-runs.jsonl

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { config, PROJECT_ROOT } from "../config.js";
import { loadRecords, textToEmbed, type QuestionRecord, type RawEntry } from "../records.js";
import { appendRunLog, gitCommit, sha256OfFile } from "../run-info.js";
import { cfApi } from "./cf-api.js";
import { WorkersAiEmbedder, WORKERS_AI_MODEL } from "./workers-ai-embedder.js";
import { indexInfo, VECTORIZE_INDEX } from "./vectorize-store.js";

const EMBED_BATCH = 50; // texts per Workers AI call
const UPSERT_BATCH = 1000; // vectors per Vectorize call (HTTP API limit: 5,000)
const D1_DATABASE = "ppl";
const CACHE_DIR = path.join(PROJECT_ROOT, ".cache");
const RUN_LOG = path.join(PROJECT_ROOT, "logs", "cloud-runs.jsonl");
const CLOUDFLARE_DIR = path.join(PROJECT_ROOT, "cloudflare");

const since = (start: number) => Math.round(performance.now() - start);
const run: Record<string, unknown> = { started_at: new Date().toISOString(), status: "running" };
const timings_ms: Record<string, number> = {};

async function main(): Promise<void> {
  const startAll = performance.now();

  // 1. Records and texts: exactly as version 1 (question + answer).
  const sourceSha = sha256OfFile(config.sourceFile);
  const raw = JSON.parse(fs.readFileSync(config.sourceFile, "utf8")) as RawEntry[];
  const { records, skipped } = loadRecords(raw);
  const texts = records.map((r) => textToEmbed(r));
  Object.assign(run, {
    source_sha256: sourceSha,
    embedding_model: WORKERS_AI_MODEL,
    vectorize_index: VECTORIZE_INDEX,
    d1_database: D1_DATABASE,
    records: records.length,
    records_skipped: skipped.length,
    git_commit: gitCommit(PROJECT_ROOT),
  });
  console.log(`Records    : ${records.length} (${skipped.length} skipped)`);

  // 2. Vectors, from the cache if it matches this source file and model.
  let t = performance.now();
  const vectors = await getVectors(records, texts, sourceSha);
  timings_ms.embed = since(t);

  // 3. Vectorize. NDJSON = one JSON object per line. Metadata "language"
  //    and "subject" allow filtering later (their indexes exist already).
  t = performance.now();
  let lastMutation = "";
  for (let start = 0; start < records.length; start += UPSERT_BATCH) {
    const ndjson = records
      .slice(start, start + UPSERT_BATCH)
      .map((r, i) =>
        JSON.stringify({ id: r.id, values: vectors[start + i], metadata: { language: r.language, subject: r.subject } }),
      )
      .join("\n");
    const result = await cfApi<{ mutationId: string }>(`vectorize/v2/indexes/${VECTORIZE_INDEX}/upsert`, {
      body: ndjson,
      contentType: "application/x-ndjson",
    });
    lastMutation = result.mutationId;
    process.stdout.write(`\rVectorize  : ${Math.min(start + UPSERT_BATCH, records.length)} / ${records.length} sent`);
  }
  process.stdout.write("\n");
  timings_ms.vectorize_upsert = since(t);

  // 4. D1: one SQL file (schema + one INSERT per record), run by Wrangler.
  t = performance.now();
  const sqlFile = path.join(CACHE_DIR, "d1-load.sql");
  fs.writeFileSync(sqlFile, buildSql(records, texts, run), "utf8");
  wrangler(["d1", "execute", D1_DATABASE, "--remote", "--yes", `--file=${sqlFile}`]);
  timings_ms.d1_load = since(t);

  // 5. Wait for Vectorize to finish processing our last change.
  t = performance.now();
  process.stdout.write("Vectorize  : processing");
  for (;;) {
    const info = await indexInfo();
    if (info.processedUpToMutation === lastMutation) {
      run.vectorize_vector_count = info.vectorCount;
      break;
    }
    if (since(t) > 15 * 60_000) throw new Error("Vectorize still processing after 15 minutes");
    process.stdout.write(".");
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  timings_ms.vectorize_processing = since(t);
  process.stdout.write(` done in ${(timings_ms.vectorize_processing / 1000).toFixed(0)} s\n`);

  // 6. Checks.
  const d1Count = Number(/"n":\s*(\d+)/.exec(
    wrangler(["d1", "execute", D1_DATABASE, "--remote", "--json", "--command=SELECT count(*) AS n FROM questions"]),
  )?.[1]);
  run.d1_row_count = d1Count;
  if (run.vectorize_vector_count !== records.length || d1Count !== records.length) {
    throw new Error(`Count mismatch: ${records.length} records, Vectorize ${run.vectorize_vector_count}, D1 ${d1Count}`);
  }
  timings_ms.total = since(startAll);
  run.status = "ok";
  console.log(`Vectorize  : ${run.vectorize_vector_count} vectors`);
  console.log(`D1         : ${d1Count} rows`);
  console.log(`Time taken : ${(timings_ms.total / 1000).toFixed(0)} s`);
}

/** Returns one vector per record: from the cache, or computed with Workers AI. */
async function getVectors(records: QuestionRecord[], texts: string[], sourceSha: string): Promise<number[][]> {
  // The cache is a small JSON description + the raw float32 numbers.
  const metaFile = path.join(CACHE_DIR, "workers-ai-vectors.json");
  const binFile = path.join(CACHE_DIR, "workers-ai-vectors.f32");
  const dims = config.embeddingDimensions;
  if (!process.argv.includes("--fresh") && fs.existsSync(metaFile) && fs.existsSync(binFile)) {
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8")) as { model: string; source_sha256: string; ids: string[] };
    if (meta.model === WORKERS_AI_MODEL && meta.source_sha256 === sourceSha && meta.ids.join() === records.map((r) => r.id).join()) {
      const buf = fs.readFileSync(binFile);
      const all = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
      console.log(`Embedding  : reused the cache (${meta.ids.length} vectors, run with --fresh to recompute)`);
      run.embedding_source = "cache";
      return meta.ids.map((_, i) => Array.from(all.subarray(i * dims, (i + 1) * dims)));
    }
  }

  const embedder = new WorkersAiEmbedder(dims);
  const vectors: number[][] = [];
  const batchTimes: number[] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH) {
    const tb = performance.now();
    vectors.push(...(await embedder.embed(texts.slice(start, start + EMBED_BATCH))));
    batchTimes.push(since(tb));
    process.stdout.write(`\rEmbedding  : ${vectors.length} / ${texts.length}`);
  }
  process.stdout.write("\n");
  run.embedding_source = "workers-ai";
  run.embed_batches = batchTimes.length;
  run.embed_batch_avg_ms = Math.round(batchTimes.reduce((a, b) => a + b, 0) / batchTimes.length);

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const all = new Float32Array(vectors.length * dims);
  vectors.forEach((v, i) => all.set(v, i * dims));
  fs.writeFileSync(binFile, Buffer.from(all.buffer));
  fs.writeFileSync(metaFile, JSON.stringify({ model: WORKERS_AI_MODEL, source_sha256: sourceSha, dims, ids: records.map((r) => r.id) }));
  return vectors;
}

/** SQL text value: NULL, or the text between quotes with ' doubled. */
const sql = (v: string | null | undefined) => (v == null ? "NULL" : `'${v.replace(/'/g, "''")}'`);

/** Same table as version 1 (sqlite-store.ts), minus the vector: it is in Vectorize. */
function buildSql(records: QuestionRecord[], texts: string[], info: Record<string, unknown>): string {
  const lines = [
    "DROP TABLE IF EXISTS questions;",
    `CREATE TABLE questions (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, language TEXT NOT NULL,
  subject TEXT NOT NULL, subtopic TEXT NOT NULL, question TEXT NOT NULL,
  option_a TEXT NOT NULL, option_b TEXT NOT NULL, option_c TEXT NOT NULL, option_d TEXT NOT NULL,
  correct_letter TEXT NOT NULL, correct_answer TEXT NOT NULL, answer_expanded TEXT,
  explanation TEXT, url TEXT, embedded_text TEXT NOT NULL);`,
  ];
  records.forEach((r, i) => {
    const values = [
      r.id, r.source, r.source_id, r.language, r.subject, r.subtopic, r.question,
      r.options.A, r.options.B, r.options.C, r.options.D,
      r.correct_letter, r.correct_answer, r.answer_expanded, r.explanation, r.url, texts[i],
    ];
    lines.push(`INSERT INTO questions VALUES (${values.map(sql).join(", ")});`);
  });
  // How this database was built, like version 1's index_info table.
  lines.push("DROP TABLE IF EXISTS index_info;", "CREATE TABLE index_info (key TEXT PRIMARY KEY, value TEXT);");
  for (const [key, value] of Object.entries({ ...info, loaded_at: new Date().toISOString() })) {
    lines.push(`INSERT INTO index_info VALUES (${sql(key)}, ${sql(typeof value === "string" ? value : JSON.stringify(value))});`);
  }
  return lines.join("\n") + "\n";
}

/**
 * Runs Wrangler (logged in with Patrick's own account) and returns its output.
 * Wrangler is started directly with Node, without a shell: each argument is
 * passed as is, so nothing in it (quotes, parentheses, "&") can be read as a
 * shell command.
 */
function wrangler(args: string[]): string {
  const wranglerJs = path.join(CLOUDFLARE_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
  const result = spawnSync(process.execPath, [wranglerJs, ...args], {
    cwd: CLOUDFLARE_DIR,
    encoding: "utf8",
    env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
  });
  if (result.status !== 0) {
    throw new Error(`wrangler ${args[0]} ${args[1]} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

main()
  .catch((err: unknown) => {
    run.status = "failed";
    run.error = err instanceof Error ? err.message : String(err);
    console.error(`\nUpload failed: ${run.error}`);
    process.exitCode = 1;
  })
  .finally(() => {
    run.finished_at = new Date().toISOString();
    run.timings_ms = timings_ms;
    appendRunLog(RUN_LOG, run);
  });
