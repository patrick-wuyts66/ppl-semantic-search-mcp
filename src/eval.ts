// Evaluation (requirements §9). Run with:
//   npm run eval                    -> uses db/ppl.db                (question + answer)
//   npm run eval -- --question-only -> uses db/ppl-question-only.db  (question only)
//   npm run eval -- --hybrid        -> vector + keyword search (§9.1), report-hybrid.md
//   npm run eval -- --cloud         -> Workers AI + Vectorize (version 2), report-cloud.md
//
// For each query of eval/queries.json:
//   - positive query (expected IDs given): PASS if one expected ID is in the
//     top 5 AND scores >= MIN_SCORE (otherwise the server would not return it)
//   - negative query (expected = []): PASS if nothing scores >= MIN_SCORE
//
// Prints a summary and writes eval/report.md, a readable report for reviewing
// the queries: each query with its expected entries and the actual top 5.

import fs from "node:fs";
import path from "node:path";
import { config, PROJECT_ROOT } from "./config.js";
import { OllamaEmbedder } from "./ollama-embedder.js";
import { openDatabase, SqliteVectorStore } from "./sqlite-store.js";
import type { Embedder, Match, VectorStore } from "./interfaces.js";
import { loadRecords, type RawEntry } from "./records.js";
import { WorkersAiEmbedder } from "./cloud/workers-ai-embedder.js";
import { VectorizeStore } from "./cloud/vectorize-store.js";

interface EvalQuery {
  id: string;
  query: string;
  language: "fr" | "en";
  subject: string | null;
  expected: string[];
  note?: string;
}

const TOP_K = 5;
const questionOnly = process.argv.includes("--question-only");
const dbFile = questionOnly ? config.dbPathQuestionOnly : config.dbPath;
const queriesFile = path.join(PROJECT_ROOT, "eval", "queries.json");
const hybrid = process.argv.includes("--hybrid");
const cloud = process.argv.includes("--cloud");
const reportName =
  "report" + (questionOnly ? "-question-only" : "") + (hybrid ? "-hybrid" : "") + (cloud ? "-cloud" : "") + ".md";
const reportFile = path.join(PROJECT_ROOT, "eval", reportName);
const indexName =
  (questionOnly ? "question only" : "question + answer") +
  (hybrid ? ", hybrid search" : "") +
  (cloud ? ", Cloudflare (Workers AI + Vectorize)" : "");

/** One line of text, for tables: no line breaks, no "|" (it would split the cell). */
const cell = (s: string) => s.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();

async function main(): Promise<void> {
  const queries = JSON.parse(fs.readFileSync(queriesFile, "utf8")) as EvalQuery[];
  const db = openDatabase(dbFile);
  const sqliteStore = new SqliteVectorStore(db, config.keywordWeight);
  let store: VectorStore = sqliteStore;
  let embedder: Embedder = new OllamaEmbedder(config.ollamaUrl, config.embeddingModel, config.embeddingDimensions);
  if (cloud) {
    // Version 2: same queries, same rules, but the vectors come from Workers
    // AI and the search runs in Vectorize. The local database is only used
    // to show the text of the expected entries in the report.
    if (hybrid || questionOnly) throw new Error("--cloud cannot be combined with --hybrid or --question-only");
    const raw = JSON.parse(fs.readFileSync(config.sourceFile, "utf8")) as RawEntry[];
    store = new VectorizeStore(new Map(loadRecords(raw).records.map((r) => [r.id, r])));
    embedder = new WorkersAiEmbedder(config.embeddingDimensions);
  }

  // Look up an entry by ID, to show the text of the expected entries.
  const getEntry = db.prepare("SELECT id, language, question, correct_answer, answer_expanded FROM questions WHERE id = ?");
  type Entry = { id: string; language: string; question: string; correct_answer: string; answer_expanded: string | null };
  const answerOf = (a: { correct_answer: string; answer_expanded: string | null }) =>
    a.answer_expanded ? `${a.correct_answer} = ${a.answer_expanded}` : a.correct_answer;

  // Embed all queries in one batch: faster than one call per query.
  const vectors = await embedder.embed(queries.map((q) => q.query));

  const results: { q: EvalQuery; top: Match[]; pass: boolean; hitRank: number | null }[] = [];
  for (const [i, q] of queries.entries()) {
    // minScore -1 = no filter: we want to SEE the scores, even the low ones.
    const top = hybrid
      ? await sqliteStore.findHybrid(vectors[i]!, q.query, TOP_K, -1)
      : await store.findSimilar(vectors[i]!, TOP_K, -1);
    const returned = top.filter((m) => m.score >= config.minScore); // what the server would return
    let pass: boolean;
    let hitRank: number | null = null;
    if (q.expected.length === 0) {
      pass = returned.length === 0;
    } else {
      const idx = returned.findIndex((m) => q.expected.includes(m.record.id));
      hitRank = idx === -1 ? null : idx + 1;
      pass = idx !== -1;
    }
    results.push({ q, top, pass, hitRank });
  }

  // ---- Console summary ----
  const passed = results.filter((r) => r.pass).length;
  console.log(`Index      : ${indexName} (${dbFile})`);
  console.log(`MIN_SCORE  : ${config.minScore}\n`);
  for (const r of results) {
    // Highest score (in hybrid mode the first result is not always the highest).
    const best = r.top.reduce<Match | undefined>((a, m) => (!a || m.score > a.score ? m : a), undefined);
    const detail = r.q.expected.length === 0
      ? `negative, best score ${best?.score.toFixed(2)}`
      : r.hitRank ? `hit at rank ${r.hitRank}` : "no expected ID in top 5";
    console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.q.id}  ${detail.padEnd(28)} ${r.q.query.slice(0, 70)}`);
  }
  const rate = ((passed / results.length) * 100).toFixed(0);
  console.log(`\nHit rate   : ${passed} / ${results.length} (${rate} %)`);

  // ---- Markdown report ----
  const md: string[] = [];
  md.push(`# Evaluation report — ${indexName}`, "");
  md.push(`Generated by \`npm run eval\` on ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.`);
  md.push(`MIN_SCORE ${config.minScore}, top ${TOP_K}. **Hit rate: ${passed} / ${results.length} (${rate} %)**`, "");
  md.push("Legend: ✅ expected entry · ⬇️ below MIN_SCORE (the server would not return it)", "");
  md.push("| Query | Result | Text |", "|---|---|---|");
  for (const r of results) {
    const res = r.pass ? "✅ PASS" : "❌ FAIL";
    md.push(`| [${r.q.id}](#${r.q.id}) | ${res} | ${cell(r.q.query)} |`);
  }
  for (const r of results) {
    md.push("", `## ${r.q.id}`, "");
    md.push(`**${r.pass ? "✅ PASS" : "❌ FAIL"}** · ${r.q.language} · ${r.q.subject ?? "negative case"}`, "");
    md.push(`> ${r.q.query}`, "");
    if (r.q.note) md.push(`*Note:* ${r.q.note}`, "");
    if (r.q.expected.length) {
      md.push("**Expected** (any one of them is a hit):", "");
      for (const id of r.q.expected) {
        const e = getEntry.get(id) as Entry | undefined;
        md.push(e ? `- \`${id}\` (${e.language}) ${cell(e.question)} → **${cell(answerOf(e))}**` : `- \`${id}\` ⚠️ not found in the database`);
      }
      md.push("");
    } else {
      md.push(`**Expected:** nothing scoring ≥ ${config.minScore}.`, "");
    }
    md.push("**Actual top 5:**", "", "| # | Score | ID | Question → right answer |", "|---|---|---|---|");
    r.top.forEach((m, k) => {
      const mark = (r.q.expected.includes(m.record.id) ? " ✅" : "") + (m.score < config.minScore ? " ⬇️" : "");
      md.push(`| ${k + 1} | ${m.score.toFixed(2)} | \`${m.record.id}\`${mark} | (${m.record.language}) ${cell(m.record.question)} → **${cell(answerOf(m.record))}** |`);
    });
  }
  fs.writeFileSync(reportFile, md.join("\n") + "\n", "utf8");
  console.log(`Report     : ${reportFile}`);
  db.close();
}

main().catch((err: unknown) => {
  console.error(`Eval failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
