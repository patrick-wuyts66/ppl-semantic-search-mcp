// The two interfaces of requirements §8.1.
//
// An interface is a contract: "anything that has these methods will do".
// The search code only knows these interfaces, never Ollama or SQLite directly.
// Later, a Cloudflare version provides other classes with the same methods
// (Workers AI, Vectorize) and the rest of the code does not change.

import type { QuestionRecord } from "./records.js";

/** Turns texts into vectors. One vector (array of numbers) per input text. */
export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
}

/** One search result: the record and how close it is (cosine similarity). */
export interface Match {
  record: QuestionRecord;
  score: number; // 1 = same meaning, 0 = unrelated
}

/** Finds the stored vectors closest to a given vector. */
export interface VectorStore {
  findSimilar(vector: number[], limit: number, minScore: number): Promise<Match[]>;
  /** Optional: vector + keyword search merged (hybrid experiment, §9.1). */
  findHybrid?(vector: number[], text: string, limit: number, minScore: number): Promise<Match[]>;
}
