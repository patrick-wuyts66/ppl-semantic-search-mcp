// The search function and the result formatting, shared by version 1 (local)
// and version 2 (Cloudflare Worker). Pure TypeScript: it only knows the
// Embedder and VectorStore interfaces, never Ollama, SQLite, Workers AI or
// Vectorize, so the same code runs in both places.

import type { Embedder, Match, VectorStore } from "../interfaces.js";
import type { QuestionRecord } from "../records.js";
import { clampLimit } from "./tool-definition.js";

export interface Searcher {
  search(query: string, limit?: number): Promise<Match[]>;
  close(): void;
}

/**
 * The search itself, in three steps:
 *   1. turn the user's question into a vector (same model as the index!)
 *   2. ask the store for the closest stored vectors
 *   3. (inside the store) drop results below minScore, best first
 */
export function makeSearcher(
  embedder: Embedder,
  store: VectorStore,
  minScore: number,
  close = () => {},
  mode: "vector" | "hybrid" = "vector",
): Searcher {
  return {
    async search(query: string, limit?: number): Promise<Match[]> {
      const text = query.trim();
      const [vector] = await embedder.embed([text]);
      if (mode === "hybrid" && store.findHybrid) {
        return store.findHybrid(vector!, text, clampLimit(limit), minScore);
      }
      return store.findSimilar(vector!, clampLimit(limit), minScore);
    },
    close,
  };
}

/** One row of the `questions` table: the same columns in SQLite (v1) and D1 (v2). */
export interface QuestionRow {
  id: string;
  source: string;
  source_id: string;
  language: "fr" | "en";
  subject: string;
  subtopic: string;
  question: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_letter: "A" | "B" | "C" | "D";
  correct_answer: string;
  answer_expanded: string | null;
  explanation: string | null;
  url: string | null;
}

/** A database row -> a record (the options go back into one object). */
export function rowToRecord(row: QuestionRow): QuestionRecord {
  return {
    id: row.id,
    source: row.source,
    source_id: row.source_id,
    language: row.language,
    subject: row.subject,
    subtopic: row.subtopic,
    question: row.question,
    options: { A: row.option_a, B: row.option_b, C: row.option_c, D: row.option_d },
    correct_letter: row.correct_letter,
    correct_answer: row.correct_answer,
    answer_expanded: row.answer_expanded,
    explanation: row.explanation,
    url: row.url,
  };
}

/**
 * Plain text for the client's model, one block per match:
 *   [AS-509] (fr) Règlementation › OACI Annexe 2 - Règles de l'air — score 0.82
 *   Question : …
 *   Bonne réponse (C) : …
 */
export function formatMatches(matches: Match[]): string {
  if (matches.length === 0) {
    return "No matching questions found in the PPL question bank for this query.";
  }
  return matches
    .map(({ record: r, score }) => {
      const fr = r.language === "fr";
      // Some entries have no sub-topic: then show the subject alone.
      const topic = r.subtopic ? `${r.subject} › ${r.subtopic}` : r.subject;
      // "Answers A and B are correct" alone tells the reader nothing: add the
      // texts of A and B after an "=".
      const answer = r.answer_expanded ? `${r.correct_answer} = ${r.answer_expanded}` : r.correct_answer;
      const lines = [
        `[${r.id}] (${r.language}) ${topic} — score ${score.toFixed(2)}`,
        fr ? `Question : ${r.question}` : `Question: ${r.question}`,
        fr ? `Bonne réponse (${r.correct_letter}) : ${answer}` : `Right answer (${r.correct_letter}): ${answer}`,
      ];
      if (r.explanation) lines.push(`${fr ? "Explication :" : "Explanation:"} ${r.explanation}`);
      return lines.join("\n");
    })
    .join("\n\n");
}
