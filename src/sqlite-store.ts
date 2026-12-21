// The VectorStore implementation for version 1: one SQLite file with the
// sqlite-vec extension.
//
// Two tables, joined on `id`:
//
//   questions        a normal table: one row per record, all its fields.
//   vec_questions    a sqlite-vec "virtual table": one 1024-number vector per id.
//                    sqlite-vec knows how to find the nearest vectors quickly.
//
// Later on Cloudflare: `questions` becomes a D1 table, `vec_questions` a
// Vectorize index. Same split, same `id`.

import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import fs from "node:fs";
import path from "node:path";
import type { Match, VectorStore } from "./interfaces.js";
import type { QuestionRecord } from "./records.js";
import { rowToRecord, type QuestionRow } from "./shared/search-core.js";
import { toFtsQuery } from "./keywords.js";

/**
 * SQLite stores a vector as a BLOB: the raw bytes of 1024 float32 numbers
 * (4 bytes each = 4096 bytes). Float32Array gives us exactly those bytes.
 */
function toBlob(vector: number[]): Buffer {
  return Buffer.from(new Float32Array(vector).buffer);
}

/** Opens (or creates) the database file and loads the sqlite-vec extension. */
export function openDatabase(file: string): Database.Database {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  sqliteVec.load(db); // adds vec0 tables and vec_* functions to this connection
  return db;
}

/** Drops and recreates both tables: every indexing run starts from scratch. */
export function recreateSchema(db: Database.Database, dimensions: number): void {
  db.exec(`
    DROP TABLE IF EXISTS questions;
    DROP TABLE IF EXISTS vec_questions;

    CREATE TABLE questions (
      id             TEXT PRIMARY KEY,
      source         TEXT NOT NULL,
      source_id      TEXT NOT NULL,
      language       TEXT NOT NULL,
      subject        TEXT NOT NULL,
      subtopic       TEXT NOT NULL,
      question       TEXT NOT NULL,
      option_a       TEXT NOT NULL,
      option_b       TEXT NOT NULL,
      option_c       TEXT NOT NULL,
      option_d       TEXT NOT NULL,
      correct_letter TEXT NOT NULL,
      correct_answer TEXT NOT NULL,
      answer_expanded TEXT,          -- texts of the options a "A and B are correct" answer points to
      explanation    TEXT,
      url            TEXT,
      embedded_text  TEXT NOT NULL   -- exactly what was sent to the model, for debugging
    );

    -- distance_metric=cosine: compare vectors by angle, not by length.
    CREATE VIRTUAL TABLE vec_questions USING vec0(
      id TEXT PRIMARY KEY,
      embedding float[${dimensions}] distance_metric=cosine
    );
  `);
}

/** Writes records and their vectors. Index i of each array belongs together. */
export function insertRecords(
  db: Database.Database,
  records: QuestionRecord[],
  texts: string[],
  vectors: number[][],
): void {
  const insertRow = db.prepare(`
    INSERT INTO questions VALUES (
      @id, @source, @source_id, @language, @subject, @subtopic, @question,
      @option_a, @option_b, @option_c, @option_d,
      @correct_letter, @correct_answer, @answer_expanded, @explanation, @url, @embedded_text
    )`);
  const insertVector = db.prepare(`INSERT INTO vec_questions (id, embedding) VALUES (?, ?)`);

  // A transaction groups all inserts into one write to disk. Without it,
  // SQLite would save after every single row, which is far slower.
  const insertAll = db.transaction(() => {
    records.forEach((r, i) => {
      insertRow.run({
        ...r,
        option_a: r.options.A,
        option_b: r.options.B,
        option_c: r.options.C,
        option_d: r.options.D,
        embedded_text: texts[i],
      });
      insertVector.run(r.id, toBlob(vectors[i]!));
    });
  });
  insertAll();
}

/**
 * Builds the keyword index (requirements §9.1) from the `questions` table.
 *
 * FTS5 is SQLite's built-in full-text search: another kind of virtual table.
 * For each word it keeps the list of rows that contain it (an "inverted
 * index"), so finding every entry with "AIP" is instant.
 * It indexes the same text as the vectors: the question and the right answer.
 *
 * tokenize='unicode61 remove_diacritics 2': split on anything that is not a
 * letter or digit, lower-case, and drop accents ("réchauffage" = "rechauffage").
 *
 * It needs no embeddings, so it can be rebuilt in seconds on an existing
 * database: `npm run index:keywords`.
 */
export function rebuildKeywordIndex(db: Database.Database): void {
  db.exec(`
    DROP TABLE IF EXISTS fts_questions;
    CREATE VIRTUAL TABLE fts_questions USING fts5(
      id UNINDEXED,              -- stored, not searched
      question,
      answer,
      tokenize = 'unicode61 remove_diacritics 2'
    );
    INSERT INTO fts_questions (id, question, answer)
      SELECT id, question, COALESCE(answer_expanded, correct_answer) FROM questions;
  `);
}

/**
 * Saves how this database was built, as key/value pairs.
 * Lets anyone (or the search server) check which model and data it contains.
 */
export function writeIndexInfo(db: Database.Database, info: Record<string, unknown>): void {
  db.exec(`
    DROP TABLE IF EXISTS index_info;
    CREATE TABLE index_info (key TEXT PRIMARY KEY, value TEXT);
  `);
  const insert = db.prepare(`INSERT INTO index_info (key, value) VALUES (?, ?)`);
  db.transaction(() => {
    for (const [key, value] of Object.entries(info)) {
      insert.run(key, typeof value === "string" ? value : JSON.stringify(value));
    }
  })();
}

/** Row of the `questions` table, plus the distance from the search. */
interface Row extends QuestionRow {
  distance: number;
}

export class SqliteVectorStore implements VectorStore {
  /** keywordWeight: weight of the keyword list in the hybrid fusion (1 = same as vectors). */
  constructor(
    private readonly db: Database.Database,
    private readonly keywordWeight = 1,
  ) {}

  async findSimilar(vector: number[], limit: number, minScore: number): Promise<Match[]> {
    // Step 1 (inner query): sqlite-vec finds the `limit` nearest vectors.
    //   "embedding MATCH ? AND k = ?" is sqlite-vec's syntax for that.
    // Step 2 (join): fetch the full record of each of those ids.
    const rows = this.db
      .prepare(
        `SELECT q.*, v.distance
           FROM (SELECT id, distance FROM vec_questions
                  WHERE embedding MATCH ? AND k = ?) AS v
           JOIN questions q ON q.id = v.id
          ORDER BY v.distance`,
      )
      .all(toBlob(vector), limit) as Row[];

    return rows.map(toMatch).filter((m) => m.score >= minScore);
  }

  /**
   * Keyword search: the ids of the entries that share the most (rare) words
   * with the query, best first. Empty if the query has no meaningful word.
   *
   * BM25 is the classic ranking formula of search engines: a word counts more
   * when it is rare in the whole bank (AIP: a few entries; "aircraft":
   * hundreds) and when the entry is short. FTS5's bm25() returns NEGATIVE
   * numbers, best = most negative, so "ORDER BY rank" (= bm25) puts the best
   * first.
   */
  findByKeywords(text: string, limit: number): string[] {
    const ftsQuery = toFtsQuery(text);
    if (!ftsQuery) return [];
    const rows = this.db
      .prepare(`SELECT id FROM fts_questions WHERE fts_questions MATCH ? ORDER BY rank LIMIT ?`)
      .all(ftsQuery, limit) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /**
   * Hybrid search (requirements §9.1): vector search and keyword search, each
   * gives a ranked list; Reciprocal Rank Fusion (RRF) merges them.
   *
   *   RRF score of an entry = sum over the lists of 1 / (60 + its rank)
   *
   * Only ranks are used, never the raw scores: cosine (0..1) and BM25
   * (negative, unbounded) are on different scales and cannot be added. An
   * entry ranked well in BOTH lists wins. The 60 is the usual constant: it
   * keeps rank 1 from crushing rank 2.
   *
   * The minScore filter still uses the COSINE score of each entry, so a
   * keyword-only match about another topic is not returned, and the scores
   * shown to the client keep their meaning.
   */
  async findHybrid(vector: number[], text: string, limit: number, minScore: number): Promise<Match[]> {
    const vectorIds = (await this.findSimilar(vector, CANDIDATES, -1)).map((m) => m.record.id);
    const keywordIds = this.findByKeywords(text, CANDIDATES);

    const fused = new Map<string, number>();
    const lists: [string[], number][] = [[vectorIds, 1], [keywordIds, this.keywordWeight]];
    for (const [list, weight] of lists) {
      list.forEach((id, i) => fused.set(id, (fused.get(id) ?? 0) + weight / (RRF_K + i + 1)));
    }
    const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);

    // Fetch the records with their cosine score, in RRF order.
    const getOne = this.db.prepare(
      `SELECT q.*, vec_distance_cosine(v.embedding, ?) AS distance
         FROM questions q JOIN vec_questions v ON v.id = q.id
        WHERE q.id = ?`,
    );
    const blob = toBlob(vector);
    const matches: Match[] = [];
    for (const id of ranked) {
      const m = toMatch(getOne.get(blob, id) as Row);
      if (m.score >= minScore) matches.push(m);
      if (matches.length === limit) break;
    }
    return matches;
  }
}

/** How many candidates each list brings to the fusion. */
const CANDIDATES = 30;
/** The constant of Reciprocal Rank Fusion. */
const RRF_K = 60;

/** One database row -> one search result. */
function toMatch(row: Row): Match {
  // sqlite-vec gives a cosine DISTANCE (0 = same direction).
  // Similarity is the opposite: score = 1 - distance (1 = same meaning).
  return { score: 1 - row.distance, record: rowToRecord(row) };
}
