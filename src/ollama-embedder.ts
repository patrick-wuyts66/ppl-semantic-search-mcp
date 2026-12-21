// The Embedder implementation for version 1: the local Ollama server.
//
// Ollama API used: POST /api/embed
//   request:  { "model": "bge-m3", "input": ["text 1", "text 2", ...] }
//   response: { "embeddings": [[0.012, -0.034, ...], [...]] }
// One HTTP call can embed many texts at once (a "batch"), which is much
// faster than one call per text.

import type { Embedder } from "./interfaces.js";

/** Thrown when Ollama cannot be reached, so callers can say so clearly. */
export class EmbeddingServiceDownError extends Error {}

export class OllamaEmbedder implements Embedder {
  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly dimensions: number,
  ) {}

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    let response: Response;
    try {
      // fetch() is built into Node.js; no extra package needed.
      response = await fetch(`${this.baseUrl}/api/embed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: this.model, input: texts }),
      });
    } catch (err) {
      // fetch only throws when there is no answer at all (Ollama not running).
      throw new EmbeddingServiceDownError(
        `The embedding service (Ollama at ${this.baseUrl}) is not reachable. Is Ollama running?`,
        { cause: err },
      );
    }

    if (!response.ok) {
      // Ollama answered, but with an error, e.g. "model not found".
      const body = await response.text();
      throw new Error(`Ollama returned HTTP ${response.status}: ${body}`);
    }

    const data = (await response.json()) as { embeddings?: number[][] };
    const vectors = data.embeddings;

    // Never trust an external answer blindly: check count and size.
    if (!vectors || vectors.length !== texts.length) {
      throw new Error(`Ollama returned ${vectors?.length ?? 0} vectors for ${texts.length} texts`);
    }
    for (const v of vectors) {
      if (v.length !== this.dimensions) {
        throw new Error(`Expected ${this.dimensions} dimensions, got ${v.length}. Wrong model?`);
      }
    }
    return vectors;
  }
}
