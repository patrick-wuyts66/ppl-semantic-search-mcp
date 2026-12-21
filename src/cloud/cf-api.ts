// Calls the Cloudflare REST API from the PC (version 2, requirements-v2.md §5).
//
// Credentials come from a `.env` file at the project root, never from the
// code and never from git (`.env` is in .gitignore):
//
//   PPL_CF_ACCOUNT_ID=...      the account ID (dashboard, Workers & Pages)
//   PPL_CF_API_TOKEN=...       a token limited to Workers AI and Vectorize
//
// The names start with PPL_ on purpose: Wrangler reads CLOUDFLARE_API_TOKEN
// and would then use our limited token instead of its own login.

import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "../config.js";

const envFile = path.join(PROJECT_ROOT, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile); // built into Node 21+

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is missing: add it to ${envFile}`);
  return value;
}

/** Every Cloudflare API answer has the same envelope. */
interface Envelope<T> {
  success: boolean;
  result: T;
  errors: { code: number; message: string }[];
}

/**
 * Calls https://api.cloudflare.com/client/v4/accounts/<account>/<apiPath>.
 * The token goes in the Authorization header as a "Bearer" token: the same
 * mechanism our own MCP server will use in phase 3.
 */
export async function cfApi<T>(apiPath: string, init: { method?: string; body?: string; contentType?: string } = {}): Promise<T> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${required("PPL_CF_ACCOUNT_ID")}/${apiPath}`;
  const response = await fetch(url, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: {
      Authorization: `Bearer ${required("PPL_CF_API_TOKEN")}`,
      ...(init.body ? { "Content-Type": init.contentType ?? "application/json" } : {}),
    },
    body: init.body,
  });
  const text = await response.text();
  let envelope: Envelope<T>;
  try {
    envelope = JSON.parse(text) as Envelope<T>;
  } catch {
    throw new Error(`Cloudflare API ${response.status} on ${apiPath}: ${text.slice(0, 300)}`);
  }
  if (!response.ok || !envelope.success) {
    const errors = envelope.errors?.map((e) => `${e.code} ${e.message}`).join("; ") || text.slice(0, 300);
    throw new Error(`Cloudflare API ${response.status} on ${apiPath}: ${errors}`);
  }
  return envelope.result;
}
