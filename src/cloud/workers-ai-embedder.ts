// The Embedder interface (src/interfaces.ts), implemented with Workers AI.
// Same contract as OllamaEmbedder: texts in, one vector per text out.

import type { Embedder } from "../interfaces.js";
import { cfApi } from "./cf-api.js";

export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";

/** What bge-m3 returns: one vector per text, and the shape [texts, dimensions]. */
interface EmbedResult {
  data: number[][];
  shape: [number, number];
}

export class WorkersAiEmbedder implements Embedder {
  constructor(private readonly dimensions = 1024) {}

  async embed(texts: string[]): Promise<number[][]> {
    const result = await cfApi<EmbedResult>(`ai/run/${WORKERS_AI_MODEL}`, {
      body: JSON.stringify({ text: texts }),
    });
    if (result.data?.length !== texts.length) {
      throw new Error(`Workers AI returned ${result.data?.length} vectors for ${texts.length} texts`);
    }
    for (const v of result.data) {
      if (v.length !== this.dimensions) {
        throw new Error(`Workers AI returned ${v.length} dimensions, expected ${this.dimensions}`);
      }
    }
    return result.data;
  }
}
