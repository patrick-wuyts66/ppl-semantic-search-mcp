# PPL semantic search

Semantic search over the Aviation School (AS) PPL theory question
bank (3,682 questions, French and English), exposed to Claude as an MCP tool,
`search_questions`. A learning project on embeddings, vector search, MCP,
Cloudflare and OAuth.

- **Version 1, local:** Ollama `bge-m3` + SQLite/sqlite-vec, MCP server on
  `http://127.0.0.1:8000/mcp`. Works offline.
- **Version 2, Cloudflare:** Workers AI `@cf/baai/bge-m3` + Vectorize + D1,
  MCP server at `https://ppl-mcp.example.com/mcp`, OAuth with Google
  login and an email allowlist (`https://ppl-auth.example.com`). Workers
  Free plan, zero cost.

## About this public copy

A snapshot of a private working repository, published to show the work. It
differs from the original in three ways:

- **The question bank is not included.** It belongs to the school. The
  indexer expects it at `data/questions_PPL_AS.json`; its format is
  described in requirements.md §5. For the same reason the eval reports
  (`eval/report*.md`), which quote the returned entries in full, are left
  out; their results are summarised in the requirements documents.
- **No Cloudflare account is attached.** The D1 and KV ids in the
  `wrangler.jsonc` files are placeholders, and the domains are
  `ppl-mcp.example.com` and `ppl-auth.example.com`. To deploy it, create
  your own resources and put their ids and your domains there.
- The history of the work is told in the requirements documents (decisions,
  measurements, dated results), not in the commit history.

## Documents

| File | Content |
|---|---|
| [requirements.md](requirements.md) | Version 1: requirements, decisions, eval results |
| [requirements-v2.md](requirements-v2.md) | Version 2: requirements, results of each phase, the OAuth flow arrow by arrow (§7.1) |
| [oauth-flow.svg](oauth-flow.svg) | OAuth login flow diagram, arrows numbered as in requirements-v2.md §7.1 |
| [security-review.md](security-review.md) | Security review of 2026-12-21 and its open findings |
| `eval/queries.json` | The 37 eval queries and the entries each should find |
| `logs/` | History of index and upload runs |

## Layout

| Path | What |
|---|---|
| `data/` | Where the question bank goes (not included) |
| `src/` | Version 1 (indexer, CLI, MCP server, eval) |
| `src/shared/` | Search logic, result format and tool text shared by both versions |
| `src/cloud/` | Node scripts run on the PC for version 2: upload to Workers AI, Vectorize and D1 |
| `cloudflare/` | Version 2 MCP Worker (`src/`, `wrangler.jsonc`) |
| `cloudflare/auth/` | Version 2 OAuth authorization server Worker |
| `cloudflare/shared/` | Scope and props shared by the two Workers |

## Version 1 (in the repository root)

```powershell
npm.cmd install
npm.cmd run index                       # build db/ppl.db (Ollama must be running)
npm.cmd run search -- "Que veut dire l'abréviation AIP ?"
npm.cmd run serve                       # MCP server on 127.0.0.1:8000/mcp
npm.cmd run eval                        # eval/report.md
```

Claude Code finds it through `.mcp.json` (project scope).

## Version 2

**Data** (repository root; needs `.env` with `PPL_CF_ACCOUNT_ID` and
`PPL_CF_API_TOKEN`):

```powershell
npm.cmd run cloud:upload                # embed with Workers AI, fill Vectorize and D1
npm.cmd run cloud:eval                  # eval/report-cloud.md
```

**Workers** (in `cloudflare/`; Wrangler logged in with `npx wrangler login`):

```powershell
npm.cmd run dev:auth                    # auth Worker on http://localhost:8788
npm.cmd run dev                         # MCP Worker on http://localhost:8787/mcp
npm.cmd run typecheck
npx.cmd wrangler deploy -c auth/wrangler.jsonc   # deploy the auth Worker first
npx.cmd wrangler deploy                          # then the MCP Worker
npx.cmd wrangler tail ppl-auth                   # live production logs
```

Local settings live in gitignored `.dev.vars` files. In `cloudflare/` they
hold the local addresses; in `cloudflare/auth/` they hold the local
addresses, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ALLOWED_EMAILS`.
In production the three secrets are Worker secrets of `ppl-auth`.

**Give someone access:**

1. Google Cloud console, project `ppl-mcp`: Google Auth Platform → Audience →
   Test users → add the address.
2. Add the address to `ALLOWED_EMAILS` in `cloudflare/auth/.dev.vars`
   (comma-separated), then send the whole list:
   `npx.cmd wrangler secret put ALLOWED_EMAILS -c auth/wrangler.jsonc`.
3. The person adds the connector: claude.ai → Customize → Connectors → Add
   custom connector → `https://ppl-mcp.example.com/mcp`. In Claude
   Code: `claude mcp add --transport http --scope user ppl-cloud
   https://ppl-mcp.example.com/mcp`.

**Remove someone:** take the address out of `ALLOWED_EMAILS` and send the
list again. Their access stops at once: their tokens are refused and their
next refresh revokes the grant.

The bank belongs to the AS: access beyond Patrick and the AS instructor
needs the school's agreement.
