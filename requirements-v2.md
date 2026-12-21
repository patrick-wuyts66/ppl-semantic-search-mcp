# PPL semantic search — requirements, version 2 (Cloudflare)

Started 2026-12-19. Version 1 (local, `requirements.md`) is finished and stays
as it is: version 2 is added next to it, it does not replace it.

## 1. Purpose

Make the `search_questions` MCP tool usable from anywhere, from **Claude Code
and claude.ai** (web, mobile), without the PC being on:

- running entirely on **Cloudflare**, embeddings included;
- at **zero cost**;
- at `https://ppl-mcp.example.com/mcp`;
- protected by **OAuth**, login with **Google**, for an allowlist of people.

It is also a learning project: Cloudflare (Workers, Workers AI, Vectorize, D1,
KV, DNS) and OAuth / OpenID Connect, on top of what version 1 taught about
embeddings and vector search. Every step is explained as it is built.

## 2. Users

- **Now:** Patrick, and one instructor of the Aviation School (AS),
  who is very technical.
- **Maybe later:** all AS students. Patrick will gauge the instructor's
  interest, then ask whether to open it to the students. That decision belongs
  to the AS (the bank is theirs), and it changes some requirements (§10).

## 3. Hard constraints

### 3.1 Zero cost

- Stay on the **Workers Free plan**. Never subscribe to Workers Paid ($5/month)
  "just in case". On the free plan, going over a daily limit makes requests
  fail until the reset (00:00 UTC); nothing is billed.
- Free limits that matter here (checked 2026-12-19 in Cloudflare's docs):

| Service | Free limit | Our use |
|---|---|---|
| Workers | 100,000 requests/day, 10 ms CPU per request | 2 Workers; the CPU limit excludes waiting on AI, Vectorize and D1 |
| Workers AI | 10,000 neurons/day; bge-m3 ≈ 1,075 neurons per million tokens | indexing ≈ 0.5 M tokens ≈ 500 neurons, once; a query: negligible |
| Vectorize | 5 M stored dimensions; 30 M queried dimensions/month | 3,682 × 1,024 = 3.77 M stored; ≈ 25,000 queries/month |
| D1 | 5 M rows read/day, 100,000 written/day, 500 MB per database | 3,682 rows written once; 5 read per query |
| KV | 100,000 reads/day, 1,000 writes/day, 1 GB | OAuth grants and tokens |
| Custom domain | included (DNS record and certificate created by Cloudflare) | 2 host names |

- Vectorize counts `(queries + stored vectors) × dimensions` per month, the
  stored vectors once per month: `(Q + 3,682) × 1,024 ≤ 30 M` gives
  Q ≤ about 25,600 queries per month, shared by all users.
- **Only one Vectorize index** fits (3.77 M of 5 M): the question + answer
  index. The question-only index of version 1 is not carried over.
- **Open point:** Cloudflare's docs contradict each other on whether Vectorize
  is on the free plan (the Vectorize pricing page says yes, "always"; a
  sentence on the Workers pricing page says paid only; both dated
  2026-12-08). Checked in phase 0 by creating the index. Fallback if refused:
  vectors in D1 and an exact cosine search in the Worker (3,682 × 1,024
  multiplications, tight under 10 ms CPU, to be measured).
  - **Checked on 2026-12-19, Wrangler 4.176.0:** on Patrick's account, a test
    index (`ppl-free-plan-test`, 32 dimensions, cosine) was created, 2 vectors
    inserted and queried (the nearest one came first), then the index was
    deleted. Inserts are **asynchronous**: the vectors became searchable after
    50 to 80 s. The upload script must wait for this before the eval
    (`wrangler vectorize info` shows `processedUpToMutation`).
  - **Free plan confirmed on 2026-12-19** in the dashboard: "Requests today
    5 / 100,000" (a daily cap exists only on Free) and an "Upgrade" button.
    The plan itself is shown under Compute → Workers plans.
- **The free limits are per account, not per project.** The account already
  hosts other Workers: they share the 100,000 requests/day,
  the Workers AI neurons and the D1 and KV limits with version 2. Negligible
  today (5 requests on 2026-12-19); to watch if one of them gets busy.

### 3.2 Security

- **Nothing is published without OAuth.** A `*.workers.dev` address or a
  custom domain is public: without authentication anyone could extract the
  whole bank, 10 entries at a time. Until OAuth works, the MCP Worker is only
  run locally with `wrangler dev`.
- No password is stored anywhere: Google identifies people.
- Secrets (Google client secret, Cloudflare API token) never go into git:
  Worker secrets (`wrangler deploy --secrets-file`, `wrangler secret put`),
  gitignored `.env` and `.dev.vars` files on the PC.
- Least privilege: the Cloudflare API token used by the upload script only has
  Workers AI (Read, Edit) and Vectorize (Edit). D1 is loaded through
  Wrangler's own login.
- Security review of 2026-12-21, with its open findings: `security-review.md`.

### 3.3 Version 1 stays intact

The local version keeps working, offline, as before. Version 2 code lives in a
`cloudflare/` folder and reuses the shared modules of `src/` instead of copying them: `records.ts`
and `src/shared/` (search logic, `formatMatches`, the tool description).

## 4. Architecture

```
Claude (claude.ai or Claude Code)
   │  OAuth: login once, then "Authorization: Bearer <token>"
   ▼
ppl-mcp.example.com   Worker "MCP server"   (OAuth resource server)
   │  token valid? (Service Binding) ► ppl-auth.example.com
   │                              Worker "auth server" (OAuth authorization
   │                              server, grants in KV, login delegated to
   │                              Google, email allowlist)
   │  search_questions:
   ├─► Workers AI  @cf/baai/bge-m3: question → 1,024 numbers
   ├─► Vectorize   index ppl-questions: the closest vectors
   └─► D1          database ppl: the text of those entries
```

| Role | Version 1 (local) | Version 2 (Cloudflare) |
|---|---|---|
| Embeddings | Ollama `bge-m3` | Workers AI `@cf/baai/bge-m3` |
| Vectors | sqlite-vec table | Vectorize index `ppl-questions`, 1,024 dimensions, cosine |
| Entry text | SQLite table `questions` | D1 database `ppl`, same columns, same `id` |
| MCP server | Node, 127.0.0.1:8000 | Worker, `ppl-mcp.example.com` |
| Security | not reachable from outside the PC | OAuth 2.1 + Google + allowlist |

The domain `example.com` is an active Cloudflare zone (name servers
`amos` and `deborah.ns.cloudflare.com`, checked 2026-12-19). Both host names
were created as Workers custom domains on 2026-12-21 (phase 4).

The token check is a Service Binding (a private call between the two
Workers), not a request to `ppl-auth.example.com`.

## 5. Data in the cloud (phase 1)

- A Node script runs **on the PC**, not in a Worker (so the 10 ms CPU and
  subrequest limits do not apply to the heavy work):
  1. read `data/questions_PPL_AS.json` with `records.ts` (same rules as
     version 1, `answer_expanded` included);
  2. compute the vectors with **Workers AI** through its REST API;
  3. write the vectors to Vectorize, with `subject` and `language` as
     metadata (for filtering later);
  4. write the records to D1.
- **Re-embed everything with Workers AI.** Do not upload the vectors computed
  by Ollama: same model name, but not necessarily the same implementation or
  numeric precision, and the query and the index must come from the same one
  (the rule of version 1's model check).
- Record each run (model, counts, timings) as version 1 does.
- **Eval against the cloud:** the same `eval/queries.json`, same pass rules.
  Compare with version 1 (31/37 at `MIN_SCORE` 0.55) and adjust `MIN_SCORE`
  for version 2 if the scores shift.

**Result (2026-12-19).** Code in `src/cloud/` (Node scripts that run on the
PC; the Worker code of phase 2 goes in `cloudflare/`). Commands:
`npm run cloud:upload` (`-- --fresh` to recompute the vectors) and
`npm run cloud:eval`. Credentials in `.env` (`PPL_CF_ACCOUNT_ID`,
`PPL_CF_API_TOKEN`): a token limited to Workers AI (Read, Edit) and
Vectorize (Edit).

- Resources created with Wrangler: D1 database `ppl` (region WEUR), Vectorize
  index `ppl-questions` (1,024 dimensions, cosine) with metadata indexes
  `language` and `subject`, created before inserting (a requirement of
  Vectorize). Bindings in `cloudflare/wrangler.jsonc`.
- Workers AI bge-m3 accepts `{ "text": [...] }` (and `{ "contexts": [...] }`;
  the docs disagree) and returns `data` (normalized vectors) and `shape`.
- **Workers AI vs Ollama, same texts:** cosine 0.99999 between the two
  vectors; values differ around the 4th decimal. Re-embedding was the right
  choice, but the difference is negligible.
- Upload run: 3,682 records, 74 Workers AI calls of 50 texts (33 s, 451 ms per
  call, against 219 s with Ollama on the PC), Vectorize upsert 53 s, D1 load
  5 s, **Vectorize processing 75 s**, total 169 s. Checked: 3,682 vectors and
  3,682 rows (1,878 en, 1,804 fr). Logged in `logs/cloud-runs.jsonl`.
- **Cloud eval: 31/37, the same verdict as version 1 on all 37 queries.** Of
  183 scores compared, 177 are identical to two decimals, the largest gap is
  0.01. Three queries (q14, q19, q24) swap ranks 4 and 5 between entries tied
  at two decimals. **`MIN_SCORE` stays 0.55** for version 2. Report:
  `eval/report-cloud.md`.

## 6. The MCP server Worker (phase 2)

- Stateless MCP over **Streamable HTTP** at `/mcp`, with the Agents SDK's
  `createMcpHandler` (Cloudflare's current recommendation; `McpAgent` is
  deprecated). A fresh `McpServer` per request, as in version 1.
- The **same tool**: name `search_questions`, same description, input schema,
  annotations, server instructions (labelled grounding rule) and output
  format. `limit` default 5, max 10.
- Bindings: `AI` (Workers AI), `VECTORIZE`, `DB` (D1); since phase 3 also
  `AUTH_SERVER` (Service Binding to the auth Worker).
- Tested with `wrangler dev` only, until OAuth works (§3.2).

**Result (2026-12-19).** `cloudflare/src/index.ts`, run with
`npm run dev` in `cloudflare/` (http://127.0.0.1:8787/mcp). Since phase 3
the local MCP Worker needs a token: run `npm run dev:auth` too (port 8788).

- Packages: `agents` 0.37.1 (`createMcpHandler` from `agents/mcp/server`),
  `@modelcontextprotocol/server` 2.4.0 (MCP SDK v2: `inputSchema` is a
  `z.object(...)`), zod 4. `wrangler types` generates the `Env` type from
  `wrangler.jsonc` (`worker-configuration.d.ts`); `npm run typecheck`.
- **Shared code** moved to `src/shared/` so both versions run the same logic:
  `tool-definition.ts` (name, instructions, description, limits) and
  `search-core.ts` (`makeSearcher`, `formatMatches`, `rowToRecord`). Only
  the Embedder and VectorStore implementations differ: `BindingEmbedder`
  (env.AI) and `VectorizeD1Store` (env.VECTORIZE for ids and scores, then
  one D1 query with `?` placeholders for the texts).
- Bindings marked `"remote": true`: with `wrangler dev` the Worker runs on
  the PC but uses the real D1, Vectorize and Workers AI (by default D1 would
  be an empty local copy and Vectorize is not simulated).
- Checks: `initialize` and `tools/list` identical to version 1;
  `tools/call` "Que veut dire l'abréviation AIP ?" → AS-1 first, score
  0.70 as in version 1, about 0.7–0.9 s per search. Claude Code connected to
  the local Worker answered a carburettor-heat question with AS-18262 and
  AS-5533 and followed the labelled grounding rule.
- Lesson: a first curl test sent "abr�viation" (the shell mangled the "é"):
  another text, so another vector, score 0.64 instead of 0.70. Embeddings
  depend on the exact characters; clients must send UTF-8 (Claude does).

## 7. OAuth with Google (phase 3)

- **Auth server Worker** built with Cloudflare's `workers-oauth-provider`:
  - discovery metadata, client registration (dynamic registration, DCR, and
    Client ID Metadata Documents, CIMD; DCR turned off on 2026-12-21, see
    `security-review.md` M1), `/oauth/token`; grants and tokens in a KV
    namespace `OAUTH_KV`;
  - **PKCE** (S256), required by OAuth 2.1 and the MCP specification;
  - `/authorize`: our own code, which first shows a consent page ("Claude
    wants to search the PPL question bank"), then sends the person to Google
    (consent before Google, as the MCP security guidance requires).
- **Google as identity provider** (OpenID Connect):
  - a Google Cloud project, a consent screen, an OAuth client ID of type "Web
    application" whose redirect URI is the auth server's callback;
  - scopes `openid email` only;
  - the auth server exchanges Google's code for an **ID token** (a signed JWT)
    and checks it: signature, issuer, audience, expiry, `email_verified`;
  - the consent screen stays in "Testing" mode with the allowed people as test
    users: a second barrier, at Google's level. Not checked (Testing mode is
    kept): whether `openid email` would need Google's verification in
    production mode.
- **Allowlist of email addresses**, kept as a Worker setting, not in git.
  Anyone not on it is refused after the Google login, even with a valid
  Google account.
- No Google token is kept: once the person is identified, the auth server
  issues its own token to Claude.
- **MCP server:** a request without a valid token gets **401** with the
  address of the protected-resource metadata, which tells Claude where to log
  in. Each token is checked with the auth server (Service Binding).
- The arrow-by-arrow explanation of the flow is part of this phase, with the
  logs of a real login.

**Result (2026-12-21), local only (`wrangler dev`, nothing deployed).**

- Google Cloud project `ppl-mcp`: consent screen "PPL search", External,
  **Testing** mode, Patrick as test user; OAuth client "ppl-auth" (Web
  application), redirect URIs `http://localhost:8788/callback` and
  `https://ppl-auth.example.com/callback`. Since 2025 Google shows the
  client secret only once, at creation.
- KV namespace `OAUTH_KV` created (id in `cloudflare/auth/wrangler.jsonc`);
  `wrangler dev` uses a local simulation of it.
- `@cloudflare/workers-oauth-provider` 1.5.0, whose recommended shape is
  exactly ours: `OAuthAuthorizationServer` in the auth Worker
  (`cloudflare/auth/`, port 8788), `OAuthResourceServer` in the MCP Worker
  (port 8787), `validateToken` over the Service Binding `AUTH_SERVER`.
  Client registration by DCR and by CIMD (Client ID Metadata Document, needs
  `global_fetch_strictly_public`). Since 2026-12-21: CIMD only, and only
  documents on `claude.ai` (`security-review.md`, M1). Scope `ppl:search`. Access token 1 hour,
  refresh 30 days. `jose` 6 checks Google's ID token.
- Settings: published addresses in `vars`; local addresses, Google ID and
  secret, `ALLOWED_EMAILS` in `.dev.vars` (gitignored). In production the
  three secrets are Worker secrets of `ppl-auth` (phase 4).
- Tests with curl: 401 + `resource_metadata` without token; both metadata
  documents; made-up token → 401 `invalid_token`; consent page shows client
  name, redirect host and the loopback warning, with `frame-ancestors 'none'`
  and a browser-bound `__Host-` cookie; Allow → Google with `openid email`,
  state, nonce, PKCE; replayed form and callback without the cookie → 400;
  a client named `<script>…` is escaped.
- **Real login with Claude Code** (`claude mcp add --transport http
  ppl-oauth-test http://localhost:8787/mcp`, then `/mcp` → Authenticate):
  401 → metadata → no `/oauth/register` call → consent → Google →
  `authorized` → `/oauth/token` → searches OK. Claude Code uses CIMD
  (confirmed later: KV holds the cached CIMD documents of Claude Code and
  claude.ai, and no client registered by Claude).
- **Refusal tests** (2026-12-21), with Patrick's own account and
  `ALLOWED_EMAILS` temporarily set to another address:
  - Found while preparing them: the allowlist was only checked at login, so
    a removed person kept access until the grant expired (up to 30 days with
    refresh tokens). Fixed twice: `validateToken()` checks the allowlist on
    every request, and `tokenExchangeCallback` refuses a refresh with
    `invalid_grant`, which revokes the grant (without it, Claude Code looped:
    refresh, new token, 401, refresh...).
  - Existing token → `token refused`, MCP answers 401; refresh → 400, grant
    revoked. New login → Google accepts, our Worker refuses; Claude Code shows
    "access_denied: This Google account is not allowed to use this server".
  - Also seen: when the auth Worker is unreachable, the MCP Worker answers
    503 (fail closed). With `wrangler dev`, restarting the auth Worker breaks
    the MCP Worker's binding: restart both.

### 7.1 The flow, arrow by arrow

![OAuth login flow with Google, arrows numbered](oauth-flow.svg)

Two OAuth exchanges, one inside the other: **Claude ↔ our auth server**
(Claude is the client; code 1, PKCE 1) and **our auth server ↔ Google** (we
are the client; code 2, PKCE 2). Google only says who you are; our auth
server decides who gets access.

**1. Discovery**

1. Claude calls `/mcp` without a token.
2. The MCP server answers `401` with `WWW-Authenticate: …resource_metadata=…`.
   That document names the auth server and the scope `ppl:search`.
3. Claude reads the auth server's metadata (`/.well-known/oauth-authorization-server`)
   and identifies itself with CIMD: its `client_id` is the URL of a document
   describing it, on `claude.ai` (the only host we accept). Dynamic
   registration (DCR, `/oauth/register`) is turned off.
4. Claude keeps a random **PKCE verifier**, and opens the browser on
   `/authorize` with its SHA-256 hash (the challenge), a `state` and the
   `resource`.

**2. Login**

5. The library checks the request (known client, exact redirect URI,
   challenge, resource). Our **consent page** names the client and where
   access will go. It comes before Google (the "confused deputy" rule). It
   cannot be framed, and its form works once, in this browser only (`__Host-` cookie).
6. On Allow, we send the browser to Google with our client ID, our
   `/callback`, `scope=openid email`, our own PKCE challenge, a `state` (ties
   Google's answer to this request and this browser) and a `nonce` (must come back inside
   the ID token).
7. Sign-in happens at Google only. We never see the password. Google lets only
   its "test users" through (barrier 1).
8. Google sends the browser back to `/callback` with a single-use code.
9. From `state` and the cookie we recover the original request. A forged,
   reused or other-browser `state` is refused.
10. Server to server: code + client secret + our PKCE verifier → **ID token**
    (a JWT signed by Google). Checked: signature, issuer, audience (our client
    ID), expiry, nonce, `email_verified`. Then nothing from Google is kept.
11. **Allowlist** (`ALLOWED_EMAILS`, barrier 2).
12. The grant is stored in KV (email in the encrypted `props`), and the
    browser is sent to Claude's redirect URI with **our** code, Claude's
    `state` and `iss`.
13. Claude checks its `state`: "Authentication successful".

**3. Token, then every search**

14. `POST /oauth/token` with our code and Claude's verifier. Its hash must
    equal the challenge of arrow 4. The code is then used up.
15. Access token (1 hour, for this resource only) and refresh token (30
    days). KV holds only their hashes.
16. Each MCP request carries `Authorization: Bearer <token>`.
17. The MCP server asks the auth server over the Service Binding (not
    reachable from the internet). The answer covers audience, expiry, scope
    and props, and the allowlist is checked again. If there is no answer:
    503 (fail closed).
18. Search: Workers AI → Vectorize → D1. When the token expires, Claude goes
    back to arrow 14 with its refresh token. The allowlist is checked there
    too; a refusal revokes the grant.

| Mechanism | Guards against |
|---|---|
| PKCE 1 (Claude ↔ us) | someone redeeming our intercepted code |
| PKCE 2 + client secret (us ↔ Google) | someone redeeming Google's code without being us |
| `state` | a login answer injected into someone else's browser |
| `nonce` | a replayed ID token, or one from another login |
| ID token audience | a Google token issued for another app |
| Consent page + cookie | a client using our Google app without asking |
| Allowlist (login, every request, every refresh) | a valid Google account that is not invited |
| Token audience + Service Binding | a token used elsewhere; a validator reachable from the internet |

## 8. Domains and clients (phases 4 and 5)

- `ppl-mcp.example.com` → MCP Worker; `ppl-auth.example.com` → auth
  Worker; both as Workers custom domains (`custom_domain = true`), DNS records
  and certificates created by Cloudflare.
- **Claude Code:** `claude mcp add --transport http --scope user ppl-cloud
  https://ppl-mcp.example.com/mcp`, then `/mcp` → Authenticate.
- **claude.ai:** custom connector, added by each user in their own account
  (result below, phase 5).

**Result of phase 4 (2026-12-21).**

- Both Workers deployed on custom domains, `workers_dev` and `preview_urls`
  off (the `*.workers.dev` address answers 404). The MCP handler accepts
  only the Host name of `MCP_RESOURCE`.
- Auth secrets uploaded with `wrangler deploy --secrets-file` from a
  temporary JSON file built from `.dev.vars`, deleted after. Cloudflare keeps
  them encrypted with the Worker; they can be replaced, never read back.
- Online checks with curl: 401 + `resource_metadata`, both metadata
  documents with the https addresses, made-up token → 401 (13/13; one 500
  just after the first deployment, while it was propagating).
- **Real login with Claude Code**: `claude mcp add --transport http --scope
  user ppl-cloud https://ppl-mcp.example.com/mcp`, then `/mcp` →
  Authenticate. Production logs (`wrangler tail`): consent, Google,
  `authorized`, token, then searches in 0.5–0.8 s.

**Phase 5, claude.ai (2026-12-21).** Custom connector added at
claude.ai/customize/connectors (URL `https://ppl-mcp.example.com/mcp`,
OAuth detected, "Claude's OAuth client (CIMD)"). claude.ai connects from
Anthropic's servers and uses the redirect URI
`https://claude.ai/api/mcp/auth_callback` for web, desktop and mobile. It
picks CIMD because our metadata advertises
`client_id_metadata_document_supported` and the `none` auth method. Free
plans allow one custom connector. Login and search work on claude.ai and in
the Claude phone app.

**Phase 5, online security checks without login (2026-12-21):** CORS
preflight from any origin is allowed (library default for browser MCP
clients; harmless because access needs a bearer token, which browsers never
send by themselves); token in the query string → 401; consent page in
production has `no-store`, `frame-ancestors 'none'`, `X-Frame-Options: DENY`
and a `__Host-` cookie; unregistered redirect URI → 400 rendered locally;
no PKCE → redirected back with `invalid_request`; made-up code at the token
endpoint → `invalid_grant`; plain http → 404.

**Phase 5, online refusal test (2026-12-21).** `ALLOWED_EMAILS` set to a
dummy address with `wrangler secret put` (a new version, "Secret Change",
live at once), test from the Claude phone app, then restored from
`.dev.vars` without displaying it. Production logs: `token refused`, then
`refresh refused, grant revoked` (400 `invalid_grant`), so the app asked to
reconnect; the new login got past Google and was refused by our allowlist.
After the restore, one reconnection on claude.ai and searches work again.

**Seen in the logs:** less than an hour after the domains went live,
scanners asked `ppl-auth` for `/.env`, `/config.json`, `/CLAUDE.md`,
`/AGENTS.md`… (new domains are found through public Certificate
Transparency logs). All answered 404, 0 bytes: the Workers serve only the
OAuth addresses and `/mcp`.

**Phase 5, usage (2026-12-21).** The upload token cannot read analytics
(least privilege), so estimates from the known volumes, to confirm in the
dashboard:

| Resource | Today | Free limit |
|---|---|---|
| Vectorize stored | 3,682 × 1,024 = 3.77 M dimensions | 5 M per month |
| Vectorize queried | ~30 searches × 1,024 | 30 M dimensions per month, ~25,000 queries with the stored ones |
| Workers AI | ~30 short queries, well under 1 neuron | 10,000 neurons per day |
| Worker requests | a few hundred (both Workers) | 100,000 per day, shared with the account's other Workers |
| KV | 8 keys (2 CIMD documents, 2 clients, 2 grants, 2 tokens); a few dozen writes | 1,000 writes per day |
| D1 | ~5 rows read per search | 5 M rows read per day |

Consent and upstream records are deleted once used, so KV holds only live
grants, tokens, clients and cached CIMD documents. The 2 "clients" are the
test registrations from the security checks; unused, they expire after 90
days.

## 9. Testing

| Test | Status (2026-12-21) |
|---|---|
| Eval against the cloud (§5) | passed: 31/37, same as version 1 |
| No token → 401 | passed, local and online |
| Invalid token → 401 | passed, local and online (expiry: 1 hour, not waited for) |
| Google account not on the allowlist → refused | passed, local and online (login, existing token, refresh) |
| No secret in the git history | passed (`security-review.md`) |
| Usage in the Cloudflare dashboard after a week | **to do** (around 2026-12-28) |

## 10. If it is opened to all AS students (not now)

Only with the AS's agreement. Then, to revisit:

- **The allowlist:** listing every student's email does not scale. Options:
  a list maintained by the school, a code given in class, or the school's own
  identity provider if it has one.
- **The free limits:** about 25,000 searches per month in total (Vectorize).
  Enough for a class, but no margin for heavy use; measure first.
- **Abuse:** a limit per user and per day, since everything is shared; and
  first fix finding M1 of `security-review.md` (anonymous registration can
  exhaust the KV quota).
- Data protection: the email addresses of the users are personal data; stop
  logging them and the search text (`security-review.md`, L4).

## 11. Phases

| Phase | Content | Done when | Status |
|---|---|---|---|
| 0 | Requirements (this file); Cloudflare account on the free plan; Wrangler installed and logged in; Vectorize available on the free plan? | Wrangler shows the account; a test Vectorize index can be created and deleted | done 2026-12-19 |
| 1 | Data in Vectorize and D1 through Workers AI; cloud eval | 3,682 entries in both; eval result recorded, `MIN_SCORE` chosen | done 2026-12-19 |
| 2 | MCP Worker, local only | `wrangler dev` answers `search_questions` like version 1 | done 2026-12-19 |
| 3 | Auth Worker, Google, allowlist, token check | full login from Claude Code against `wrangler dev` | done 2026-12-21 |
| 4 | Custom domains, deploy | both host names answer over HTTPS; `/mcp` without a token → 401 | done 2026-12-21 |
| 5 | Claude Code and claude.ai connected; security tests | both clients search after login; all §9 tests pass | done 2026-12-21, except the one-week usage check |

## 12. Out of scope for version 2

- Web pages per question (the `url` field stays empty).
- Hybrid search (rejected in version 1, §9.1 of `requirements.md`).
- A paid plan of any kind.
