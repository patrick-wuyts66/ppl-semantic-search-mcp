// The MCP server (requirements §8.2–8.3). Run with: npm run serve
//
// MCP in one paragraph: the client (Claude Code) and this server exchange
// JSON-RPC messages over HTTP. On connect the client sends "initialize" and
// receives our name and instructions; then "tools/list" to learn which tools
// exist and their input schema; then "tools/call" each time its model decides
// to use a tool. The SDK handles that protocol; we only declare the tool and
// write what it does.
//
// Transport: Streamable HTTP, at http://127.0.0.1:8000/mcp, in "stateless"
// mode: every HTTP request is handled on its own, no session is kept.

import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { config } from "./config.js";
import { createLocalSearch, formatMatches } from "./search.js";
import {
  INSTRUCTIONS,
  LIMIT_DESCRIPTION,
  MAX_QUERY_LENGTH,
  QUERY_DESCRIPTION,
  SERVER_NAME,
  TOOL_DESCRIPTION,
  TOOL_NAME,
  TOOL_TITLE,
} from "./shared/tool-definition.js";
import { EmbeddingServiceDownError } from "./ollama-embedder.js";

const HOST = "127.0.0.1"; // this PC only. Never 0.0.0.0 (= every network card).
const PORT = Number(process.env.PORT ?? 8000);

// Opened once at start-up and shared by all requests.
const searcher = createLocalSearch();

/** Builds a fresh MCP server object with our one tool. Cheap; done per request. */
function buildMcpServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    TOOL_NAME,
    {
      title: TOOL_TITLE,
      description: TOOL_DESCRIPTION,
      // zod describes the input; the SDK turns it into the JSON Schema the
      // client sees, and validates every call against it.
      inputSchema: {
        query: z
          .string()
          .min(1)
          .max(MAX_QUERY_LENGTH)
          .describe(QUERY_DESCRIPTION),
        limit: z
          .number()
          .int()
          .optional()
          .describe(LIMIT_DESCRIPTION),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      const started = performance.now();
      try {
        // limit is clamped to 1..10 inside search(), out-of-range values included.
        const matches = await searcher.search(query, limit);
        log(`search "${query}" -> ${matches.length} result(s) in ${Math.round(performance.now() - started)} ms`);
        // "No matching questions" is a normal answer, not an error.
        return { content: [{ type: "text", text: formatMatches(matches) }] };
      } catch (err) {
        const message =
          err instanceof EmbeddingServiceDownError
            ? "The embedding service (Ollama) is down, so the question bank cannot be searched right now."
            : `Search failed: ${err instanceof Error ? err.message : String(err)}`;
        log(`search "${query}" FAILED: ${message}`);
        // isError tells the client's model that the tool failed.
        return { isError: true, content: [{ type: "text", text: message }] };
      }
    },
  );
  return server;
}

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

/** Reads the whole HTTP request body and parses it as JSON. */
async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

const httpServer = http.createServer(async (req, res) => {
  if (req.url?.split("?")[0] !== "/mcp") {
    res.writeHead(404).end("Not found. The MCP endpoint is /mcp\n");
    return;
  }
  // Stateless mode: clients only POST. GET (server-to-client stream) and
  // DELETE (end a session) are for stateful servers.
  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST" }).end("Method not allowed\n");
    return;
  }

  let body: unknown;
  try {
    body = await readJson(req);
  } catch {
    res.writeHead(400).end("Body is not valid JSON\n");
    return;
  }

  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // undefined = stateless
    enableJsonResponse: true, // answer with plain JSON rather than an event stream
    // DNS-rebinding protection: a web page in your browser could otherwise try
    // to call this local server. Only requests addressed to our own host name
    // are accepted.
    enableDnsRebindingProtection: true,
    allowedHosts: [`127.0.0.1:${PORT}`, `localhost:${PORT}`],
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    log(`request failed: ${err instanceof Error ? err.message : String(err)}`);
    if (!res.headersSent) res.writeHead(500).end("Internal error\n");
  }
});

httpServer.listen(PORT, HOST, () => {
  log(`ppl-search MCP server listening on http://${HOST}:${PORT}/mcp`);
  log(`database ${config.dbPath}, model ${config.embeddingModel}, MIN_SCORE ${config.minScore}`);
});

// Ctrl+C: close cleanly.
process.on("SIGINT", () => {
  log("stopping");
  httpServer.close();
  searcher.close();
  process.exit(0);
});
