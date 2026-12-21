# Security review — PPL semantic search, versions 1 and 2

Date: 2026-12-21. Scope: the whole repository (version 1, local; version 2,
Cloudflare), its git history, its dependencies, the two published Workers
(`ppl-auth.example.com`, `ppl-mcp.example.com`), the Google OAuth
client, and the credentials kept on the PC. Method: code reading, `npm
audit`, a search of the full git history for secrets, and live probes of the
published services (no attack beyond what an anonymous visitor can send).

**Overall:** no high-severity finding. The protection of the search itself
works: without a valid token issued to an allowlisted Google account, nothing
gets past the 401. The main weaknesses are on **availability** (the
anonymous OAuth endpoints can be used to burn the free KV quota) and on the
**credentials kept on the PC**.

## Summary

| # | Finding | Severity | Status |
|---|---|---|---|
| M1 | Anonymous client registration (DCR) and CIMD fetches can exhaust the free KV write quota | Medium | **reduced** 2026-12-21: DCR off, CIMD limited to claude.ai; rate-limiting rule still to add |
| M2 | Powerful credentials stored on the PC | Medium | open |
| L1 | No maximum length on the search query; internal error text returned | Low | **fixed** 2026-12-21 |
| L2 | Plain HTTP not redirected, no HSTS | Low | open |
| L3 | Google OAuth client keeps the localhost redirect URI | Low | accepted for now |
| L4 | Personal data (emails, search text) in Worker logs | Low | accepted |
| L5 | Test artefacts left in production KV | Info | **fixed** 2026-12-21 |
| L7 | `wrangler dev` broken since phase 4 (found while testing the fixes) | Info | **fixed** 2026-12-21 |
| L6 | Version 1 local server has no authentication | Info | accepted |

## Findings

### M1. Anonymous registration can exhaust the free KV quota (availability)

- `/oauth/register` (DCR) is open to anyone, as the MCP specification
  expects. Each registration is a KV write, and there is no size limit: a
  test registration with a 200 KB `client_name` was accepted (HTTP 201) and
  is stored for 90 days.
- `/authorize` accepts any `https` URL as a CIMD `client_id`: the Worker
  fetches it (outbound request) and caches the document in KV (another
  write). `global_fetch_strictly_public` limits these fetches to the public
  internet (no SSRF towards Cloudflare-internal origins).
- KV Free allows 1,000 writes per day. Token refreshes and logins also write
  to KV. A script making ~1,000 anonymous requests would block logins and
  token renewals for everyone until the next day.
- **No cost risk** while the account stays on the Workers Free plan: limits
  fail closed instead of billing.
- **Fix:**
  1. Turn off DCR (`clientRegistrationEndpoint` removed). Claude Code and
     claude.ai both use CIMD (observed in the logs: no `/oauth/register`).
  2. In `/authorize`, before `parseAuthRequest()`, accept only CIMD
     `client_id` URLs on an allowlist of hosts (`claude.ai`, and
     `claude.com` if it ever changes), so no other document is fetched or
     cached.
  3. Optional: one Cloudflare rate-limiting rule (the Free plan includes
     one) on `ppl-auth.example.com`.

**Done on 2026-12-21 (fixes 1 and 2):**

- `clientRegistrationEndpoint` removed: `/oauth/register` answers 404, and
  the metadata no longer advertises a `registration_endpoint`.
- Before the library sees a request, the auth Worker reads every
  `client_id` it carries: in the query string, in a form body (token and
  revocation requests), or in a Basic header. If one is an https URL whose
  host is not `claude.ai`, the answer is 401 `invalid_client`, with no
  fetch and no KV write.
- Tested locally and in production: foreign document at `/authorize` and
  `/oauth/token` → 401; `claude.ai`'s own document → consent page (200);
  look-alike host `claude.ai.evil.example` → 401.

**Still open:** a request to `/authorize` with Claude's own `client_id`
is valid, and it writes a consent record to KV (10 minutes). So anyone can
still spend the KV write quota, only more slowly: one write per request
instead of two, and no 200 KB records. Fix 3, a rate-limiting rule, closes
it. It is a zone setting in the dashboard (Security → WAF → Rate limiting
rules), for example: host `ppl-auth.example.com`, more than 20
requests in 10 seconds from one IP → block for 10 seconds.

### M2. Powerful credentials stored on the PC

| Credential | Where | What it can do |
|---|---|---|
| Wrangler OAuth login | `%APPDATA%\xdg.config\.wrangler\config\default.toml` | almost everything on the Cloudflare account, including its other Workers |
| API token "ppl-semantic-search upload" | `.env` (gitignored) | Workers AI, **Vectorize Edit** (can delete or overwrite the index) |
| Google client secret | `cloudflare/auth/.dev.vars` (gitignored) | act as our app towards Google |
| `ALLOWED_EMAILS` | `cloudflare/auth/.dev.vars` | not secret, but personal data |

- None of them is in git: the full history was searched (`GOCSPX`, the
  account ID, `@gmail.com` outside commit authors, private keys, token
  patterns): 0 hits. `.env`, `.dev.vars` and `.wrangler/` are gitignored.
- Malware on the PC would get control of the whole Cloudflare account.
- **Fix:**
  - Give the API token an expiry date, or revoke it now and create a new
    one only when the bank needs re-uploading.
  - Optional: `wrangler logout` when not deploying.
  - Make sure two-factor authentication is on for the Cloudflare, Google
    and GitHub accounts.

### L1. No maximum query length; internal errors returned

- `query` has `min(1)` but no maximum (v1 and v2). A huge query costs more
  Workers AI neurons and is written in full to the logs. Only allowlisted
  users can call the tool, so the risk is low.
- On failure the tool returns `Search failed: <internal message>` (D1,
  Vectorize or Workers AI error text) to the client.
- **Fix:** `z.string().min(1).max(500)`. Return a generic message to the
  client and keep the detail in the logs.
- **Done on 2026-12-21:** `MAX_QUERY_LENGTH = 500` in
  `src/shared/tool-definition.ts`, used by both servers. The schema Claude
  sees now says `maxLength: 500`; tested on version 1: 501 characters →
  validation error, 500 → searched. The Worker returns "Search failed: the
  question bank is unavailable right now", and logs the details.

### L2. Plain HTTP not redirected, no HSTS

- `http://ppl-mcp.example.com/mcp` reaches the Worker and answers 404.
  A client configured with `http://` by mistake would therefore send its
  bearer token unencrypted to Cloudflare. The token is refused there, but it
  has been exposed on the network.
- No `Strict-Transport-Security` header.
- **Fix:** "Always Use HTTPS" and HSTS on the zone. These settings apply to
  the whole `example.com` zone (other sites too): check those first.

### L3. Localhost redirect URI still registered at Google

- The Google OAuth client lists `http://localhost:8788/callback` next to the
  production callback. A Google code sent there is useless without our
  client secret and our PKCE verifier, which stay on the server.
- **Fix if wanted:** remove it while not developing; add it back for local
  tests.

### L4. Personal data in logs

- The Workers log the email (`authorized`, `refused`) and each search text.
  They are visible to the account owner only, with `wrangler tail` (and in
  Workers Logs if that is enabled on the account).
- Accepted for two users. If the server is opened to students, log a hash
  of the email instead, and no search text.

### L5. Test artefacts in production KV

- Three clients registered by the security checks of 2026-12-21, including
  the 200 KB one. They expire by themselves after 90 days.
- **Fix:** delete the three `client:` keys from `OAUTH_KV`.
- **Done on 2026-12-21:** deleted; `OAUTH_KV` holds no `client:` record.

### L7. `wrangler dev` broken since phase 4

- Found while testing the fixes: with a custom domain in `routes`, `wrangler
  dev` rewrites every request URL to that domain
  (`http://ppl-auth.example.com/...`). The library compares the
  request's origin with `ISSUER` (`http://localhost:8788`), so every OAuth
  address answered 404 locally. Production was not affected.
- **Done on 2026-12-21:** `"dev": { "host": "localhost:8788" }` (auth) and
  `"localhost:8787"` (MCP) in the two `wrangler.jsonc` files.

### L6. Version 1 local server has no authentication

- `npm run serve` listens on `127.0.0.1:8000` only, with DNS-rebinding
  protection (the `Host` must be `127.0.0.1:8000` or `localhost:8000`). Any
  program running on the PC can query it. The request body size is not
  limited.
- Accepted: it is a local tool, and the data is the same bank.

## Controls verified (working as intended)

As of the review, before the fixes above.

**Authentication and tokens**
- No token, a made-up token, or a token in the query string → 401.
- Token audience bound to `https://ppl-mcp.example.com/mcp`.
- Access token 1 hour, refresh token 30 days. Tokens, codes and secrets are
  stored as hashes in KV, and the props are encrypted.
- PKCE S256 required: a request without PKCE is refused with
  `invalid_request`.
- Unregistered redirect URI → 400, rendered locally (no open redirect).
- A made-up authorization code → `invalid_grant`.

**Allowlist**
- Checked at login, on every token validation and on every refresh. A
  refusal revokes the grant. Tested locally and online.
- Google consent screen in Testing mode: a second barrier at Google.

**Google ID token**
- Checked with `jose`: signature (Google JWKS), issuer, audience, expiry,
  nonce, `email_verified`.
- PKCE and `state` towards Google too. No Google token is kept.

**Consent page**
- `Cache-Control: no-store`, `frame-ancestors 'none'`, `X-Frame-Options:
  DENY`.
- `__Host-` cookie (Secure, HttpOnly, SameSite=Lax). The form is single-use
  and bound to the browser.
- Client name escaped (`<script>` test).

**Between the two Workers**
- Token check over a Service Binding, not reachable from the internet.
- Fail closed: if the auth server is unreachable, the answer is 503.

**MCP Worker**
- Accepts only its own `Host`.
- CORS is open, which is harmless: access needs a bearer token, which
  browsers never send by themselves.
- D1 is queried with `?` placeholders only.

**Exposure**
- `workers.dev` addresses and preview URLs are off.
- Scanners already probe the domains (`/.env`, `CLAUDE.md`,
  `config.json`…): all answer 404 with 0 bytes.

**Secrets**
- Uploaded with `deploy --secrets-file` from a temporary file, deleted after.
- Not readable back from Cloudflare.
- None in git or in its history.

**Dependencies**
- `npm audit`: 0 vulnerabilities in both packages.
- Lockfiles committed.
- Install scripts denied (`allowScripts`) for esbuild, workerd,
  better-sqlite3 and core-js-pure.

**Cost**
- Workers Free plan: no billing. Over a limit, requests fail.

## Data and governance

- The AS question bank is in the private GitHub repository
  (`data/questions_PPL_AS.json`) and in Cloudflare D1 and Vectorize (region WEUR). Cloudflare does not use Workers AI inputs for
  training.
- Access beyond Patrick and the AS instructor needs the AS agreement
  (requirements-v2.md §2 and §10).
