// Version 2: the PPL search MCP server as a Cloudflare Worker
// (requirements-v2.md §6). Phase 2: the MCP server; phase 3: protected by
// OAuth. In OAuth terms this Worker is the "resource server": it accepts
// access tokens issued by the auth server Worker (auth/), and checks each one
// with it over a Service Binding.
//
// Same tool as version 1 (src/server.ts): the tool text, the search logic and
// the formatting come from src/shared/. Only the two building blocks change:
//
//   version 1 (PC)        version 2 (here)
//   OllamaEmbedder    ->  BindingEmbedder      env.AI        (Workers AI)
//   SqliteVectorStore ->  VectorizeD1Store     env.VECTORIZE + env.DB
//
// Stateless, like version 1: every request gets a fresh MCP server.

import { createMcpHandler } from "agents/mcp/server";
import {
  OAuthResourceServer,
  insufficientScope,
  type AuthorizationServerBinding,
} from "@cloudflare/workers-oauth-provider";
import { SEARCH_SCOPE, type AuthProps } from "../shared/auth.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Embedder, Match, VectorStore } from "../../src/interfaces.js";
import { formatMatches, makeSearcher, rowToRecord, type QuestionRow } from "../../src/shared/search-core.js";
import {
  INSTRUCTIONS,
  LIMIT_DESCRIPTION,
  MAX_QUERY_LENGTH,
  QUERY_DESCRIPTION,
  SERVER_NAME,
  TOOL_DESCRIPTION,
  TOOL_NAME,
  TOOL_TITLE,
} from "../../src/shared/tool-definition.js";

const MODEL = "@cf/baai/bge-m3";
const DIMENSIONS = 1024;

/** Embedder through the AI binding: no URL, no token, Cloudflare connects it. */
class BindingEmbedder implements Embedder {
  constructor(private readonly ai: Ai) {}

  async embed(texts: string[]): Promise<number[][]> {
    const result = (await this.ai.run(MODEL, { text: texts })) as { data?: number[][] };
    const data = result.data;
    if (!data || data.length !== texts.length || data.some((v) => v.length !== DIMENSIONS)) {
      throw new Error("Workers AI returned an unexpected result");
    }
    return data;
  }
}

/**
 * Vectorize finds the closest vectors (ids + scores); D1 holds the text.
 * Two steps, like version 1's join between vec_questions and questions.
 */
class VectorizeD1Store implements VectorStore {
  constructor(
    private readonly index: VectorizeIndex,
    private readonly db: D1Database,
  ) {}

  async findSimilar(vector: number[], limit: number, minScore: number): Promise<Match[]> {
    const { matches } = await this.index.query(vector, { topK: limit, returnMetadata: "none" });
    // With the cosine metric, the score is already the similarity (1 = same).
    const kept = matches.filter((m) => m.score >= minScore);
    if (kept.length === 0) return [];

    // One query for all ids: "?" placeholders, never text pasted into SQL.
    const placeholders = kept.map(() => "?").join(", ");
    const { results } = await this.db
      .prepare(`SELECT * FROM questions WHERE id IN (${placeholders})`)
      .bind(...kept.map((m) => m.id))
      .all<QuestionRow>();
    const byId = new Map(results.map((row) => [row.id, row]));

    // Keep Vectorize's order (best first); D1 returns rows in any order.
    return kept.flatMap((m) => {
      const row = byId.get(m.id);
      return row ? [{ score: m.score, record: rowToRecord(row) }] : [];
    });
  }
}

/** Builds a fresh MCP server with our one tool, for one request. */
function buildMcpServer(env: Env): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: "0.2.0" }, { instructions: INSTRUCTIONS });
  const searcher = makeSearcher(
    new BindingEmbedder(env.AI),
    new VectorizeD1Store(env.VECTORIZE, env.DB),
    Number(env.MIN_SCORE),
  );

  server.registerTool(
    TOOL_NAME,
    {
      title: TOOL_TITLE,
      description: TOOL_DESCRIPTION,
      inputSchema: z.object({
        query: z.string().min(1).max(MAX_QUERY_LENGTH).describe(QUERY_DESCRIPTION),
        limit: z.number().int().optional().describe(LIMIT_DESCRIPTION),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      const started = Date.now();
      try {
        const matches = await searcher.search(query, limit);
        console.log(`search "${query}" -> ${matches.length} result(s) in ${Date.now() - started} ms`);
        return { content: [{ type: "text", text: formatMatches(matches) }] };
      } catch (err) {
        // The details (D1, Vectorize or Workers AI error text) go to our logs
        // only; the client gets a generic message (security-review.md, L1).
        console.log(`search "${query}" FAILED: ${err instanceof Error ? err.message : String(err)}`);
        return { isError: true, content: [{ type: "text", text: "Search failed: the question bank is unavailable right now. Try again later." }] };
      }
    },
  );
  return server;
}

/** Answers the MCP protocol on /mcp, for a request whose token is already checked. */
function mcpHandler(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // createMcpHandler handles the MCP protocol on /mcp (Streamable HTTP),
  // calls our factory for each request, and checks the Host and Origin
  // headers (the DNS-rebinding protection of version 1).
  const handler = createMcpHandler(() => buildMcpServer(env), {
    route: "/mcp",
    // Only our own address (localhost with wrangler dev): any other Host
    // header is refused, whatever routed the request here.
    allowedHostnames: [new URL(env.MCP_RESOURCE).hostname],
  });
  return handler(request, env, ctx);
}

// The OAuth layer in front of the MCP server. For each request it:
//   - serves /.well-known/oauth-protected-resource/mcp ("my auth server is ...");
//   - answers 401 + WWW-Authenticate pointing to that document when there is no
//     valid token: that is how Claude discovers it must log in;
//   - otherwise asks the auth server (Service Binding) whether the token is
//     valid FOR THIS RESOURCE and not expired, then calls the handler with
//     ctx.props (the email) and ctx.auth (scopes...).
let cached: { key: string; server: OAuthResourceServer<Env, AuthProps> } | undefined;
function resourceServer(env: Env): OAuthResourceServer<Env, AuthProps> {
  const key = `${env.MCP_RESOURCE} ${env.AUTH_ISSUER}`;
  if (cached?.key !== key) {
    cached = {
      key,
      server: new OAuthResourceServer<Env, AuthProps>({
        resourceMetadata: {
          resource: env.MCP_RESOURCE,
          authorization_servers: [env.AUTH_ISSUER],
          resource_name: "PPL question bank search",
          bearer_methods_supported: ["header"],
        },
        requiredScopes: [SEARCH_SCOPE], // advertised; checked below
        validateToken: (env) => (env.AUTH_SERVER as unknown as AuthorizationServerBinding<AuthProps>).validateToken,
        handler: {
          fetch(request, env, ctx) {
            if (!ctx.auth.scope.includes(SEARCH_SCOPE)) return insufficientScope(ctx.auth, [SEARCH_SCOPE]);
            return mcpHandler(request, env, ctx);
          },
        },
      }),
    };
  }
  return cached.server;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return resourceServer(env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
