// The VectorStore interface (src/interfaces.ts), implemented with Vectorize,
// for the eval on the PC. In the Worker (phase 2) the same search goes
// through the VECTORIZE binding instead of the REST API.
//
// Vectorize only returns ids and scores; the text of each entry is looked up
// in `records` (on the PC: the records read from the JSON file; in the
// Worker: D1).

import type { Match, VectorStore } from "../interfaces.js";
import type { QuestionRecord } from "../records.js";
import { cfApi } from "./cf-api.js";

export const VECTORIZE_INDEX = "ppl-questions";

interface QueryResult {
  count: number;
  matches: { id: string; score: number }[];
}

/** Where an index stands: how many vectors, and up to which change it is processed. */
export interface IndexInfo {
  dimensions: number;
  vectorCount: number;
  processedUpToMutation: string;
  processedUpToDatetime: string;
}

export class VectorizeStore implements VectorStore {
  constructor(private readonly records: Map<string, QuestionRecord>) {}

  async findSimilar(vector: number[], limit: number, minScore: number): Promise<Match[]> {
    const result = await cfApi<QueryResult>(`vectorize/v2/indexes/${VECTORIZE_INDEX}/query`, {
      body: JSON.stringify({ vector, topK: limit, returnMetadata: "none", returnValues: false }),
    });
    // With the cosine metric, Vectorize's score is already the similarity
    // (1 = same direction): no "1 - distance" as with sqlite-vec.
    return result.matches
      .map((m) => {
        const record = this.records.get(m.id);
        if (!record) throw new Error(`Vectorize returned ${m.id}, which is not in the records`);
        return { record, score: m.score };
      })
      .filter((m) => m.score >= minScore);
  }
}

export function indexInfo(): Promise<IndexInfo> {
  return cfApi<IndexInfo>(`vectorize/v2/indexes/${VECTORIZE_INDEX}/info`);
}
