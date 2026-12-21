// Collects metadata about an indexing run: which software, which model,
// which data, how long each phase took. Saved after each run in:
//   - logs/index-runs.jsonl    (history: one JSON object per line, appended)
//   - the index_info table of the database that was built
//
// Every lookup here is "best effort": if one fails we record null instead of
// stopping the indexing run.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** Fingerprint of a file: changes if even one byte of the file changes. */
export function sha256OfFile(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** The git commit of the code that ran, so a result can be traced to its code. */
export function gitCommit(cwd: string): string | null {
  try {
    const hash = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain", "--", "src"], { cwd, encoding: "utf8" }).trim();
    return dirty ? `${hash}+uncommitted` : hash;
  } catch {
    return null;
  }
}

async function getJson(url: string, body?: unknown): Promise<any> {
  try {
    const res = await fetch(url, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** What Ollama says about itself and about the embedding model. */
export async function ollamaInfo(baseUrl: string, model: string) {
  const [version, tags, show, ps] = await Promise.all([
    getJson(`${baseUrl}/api/version`),
    getJson(`${baseUrl}/api/tags`), // installed models, with their digest
    getJson(`${baseUrl}/api/show`, { model }), // model details
    getJson(`${baseUrl}/api/ps`), // models loaded in memory right now
  ]);
  const installed = tags?.models?.find((m: any) => m.name === model || m.name === `${model}:latest`);
  const loaded = ps?.models?.find((m: any) => m.name === model || m.name === `${model}:latest`);
  return {
    ollama_version: version?.version ?? null,
    model_digest: installed?.digest ?? null, // exact model version
    model_parameters: show?.details?.parameter_size ?? null,
    model_quantization: show?.details?.quantization_level ?? null,
    // How much of the model sat in GPU memory (VRAM). Equal to size = all on GPU.
    model_size_bytes: loaded?.size ?? null,
    model_vram_bytes: loaded?.size_vram ?? null,
  };
}

/** Appends one run to the history file (creates the folder and file if needed). */
export function appendRunLog(file: string, entry: object): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
}
