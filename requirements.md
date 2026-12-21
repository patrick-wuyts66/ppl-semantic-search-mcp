# PPL semantic search — requirements, version 1 (local)

## 1. Purpose

A learning project about embeddings, vector databases and RAG, built on the
Aviation School (AS) PPL question bank.

Version 1 is a **semantic search service exposed as an MCP server**. A user asks
a question in plain words (French or English); the server finds the closest
questions in the bank and returns them with their right answer. The MCP client
(Claude Code) does the writing of the final reply. The server does retrieval
only; no language model generates text on the server side.

## 2. Hard constraint: fully local, no internet

Version 1 must run **entirely on the local PC, with the network disconnected**.

- No call to any cloud service or external API at runtime: no OpenAI, Voyage,
  Cloudflare, Hugging Face or other hosted endpoint. Embeddings come from the
  local Ollama instance only.
- All dependencies (npm packages, the sqlite-vec extension, the bge-m3 model)
  are installed once beforehand. After that, the indexer, the MCP server and
  the test CLI must work offline.
- No telemetry, no runtime downloads, no CDN assets.
- The only component that needs internet is the MCP client (Claude Code), which
  talks to Anthropic. That is outside the scope of this project. Offline
  behaviour is checked with the local CLI (see section 9).

Cloudflare is the planned target for a **later** version (section 11). Version 1
must not depend on it, but should be designed so the move is easy.

## 3. Environment

- Windows 10 PC, NVIDIA GTX 1050 Ti (4 GB VRAM).
- Ollama installed and running on `http://127.0.0.1:11434`.
- Embedding model: `bge-m3` (multilingual, 1024 dimensions), pulled beforehand
  with `ollama pull bge-m3`.
- Node.js 20 LTS or newer.
- Project folder: a local folder outside OneDrive.
- Source control: private GitHub repository `patrick-wuyts66/ppl-semantic-search`.
  The repository is the source of truth; the working folder is synchronized
  with it through git. Generated files (`node_modules`, the SQLite database)
  are not committed.

## 4. Technology choices

| Concern | Version 1 (local) | Why |
|---|---|---|
| Language | TypeScript on Node.js | Same language as Cloudflare Workers, so the later move is a port, not a rewrite |
| Embeddings | Ollama, `bge-m3`, `POST /api/embed` | Free, local, handles French and English in the same vector space |
| Vector store | SQLite file + `sqlite-vec` extension (via `better-sqlite3`) | Simple, transparent, the similarity maths stays visible |
| MCP | Official MCP TypeScript SDK, **Streamable HTTP** transport | HTTP from day one, ready for remote use later |
| Similarity | Cosine | Standard for bge-m3; same metric as Vectorize later |

## 5. Source data

- File: `data/questions_PPL_AS.json` in this repository, a copy of
  the school's file kept on OneDrive
  (copied 2026-12-18). The indexer reads the repository copy.
- **Read-only.** The project never writes to this file or to the OneDrive
  original. The indexer only reads it; it never modifies it. To refresh the
  data, copy the OneDrive file again and commit it.
- Format: a JSON array of 3,682 entries. Each entry is an array of 11 strings,
  with no field names:

| Index | Content | Example |
|---|---|---|
| 0 | Question ID at AS, unique across the file | `"509"` |
| 1 | Language, `FR` or `EN` | `"FR"` |
| 2 | Subject (9 main subjects, named per language) | `"Règlementation"` / `"Air Law"` |
| 3 | Sub-topic | `"OACI Annexe 2 - Règles de l'air"` |
| 4 | Question text | |
| 5–8 | Answer options A, B, C, D | |
| 9 | Letter of the right answer | `"C"` |
| 10 | Explanation (empty for almost all entries) | `""` |

- About 1,804 French and 1,878 English questions. A French question and its
  English version have **different IDs** and are not linked.
- Index **both languages**. bge-m3 matches across languages, so a French
  question can find English entries and the reverse.

## 6. Data model

The indexer turns each raw entry into a named record:

| Field | Value |
|---|---|
| `id` | `"AS-<source_id>"`, e.g. `"AS-509"`. Stable, never reused. Max 64 bytes (Vectorize limit). |
| `source` | `"AS"`. A future source (another question site) gets its own prefix. |
| `source_id` | Original ID from index 0 |
| `language` | `"fr"` or `"en"` |
| `subject` | Index 2 |
| `subtopic` | Index 3 |
| `question` | Index 4 |
| `options` | A–D texts |
| `correct_letter` | Index 9 |
| `correct_answer` | **Full text** of the right option, not the letter |
| `answer_expanded` | When the right answer only points to other options ("Answers A and B are correct"), the texts of those options joined by " ; ". Otherwise null. See §7. |
| `explanation` | Index 10, or null |
| `url` | null for now; reserved for a link to a question page later |

Rules:
- Skip and report (don't crash on) entries whose correct letter doesn't point to
  a non-empty option.
- Trim whitespace. Keep the original wording and accents.

## 7. Indexing

- **No chunking.** One record = one vector. Each question with its answer is
  far below bge-m3's input limit.
- Text to embed, per record:
  - French: `Question : <question>\nRéponse : <correct_answer>`
  - English: `Question: <question>\nAnswer: <correct_answer>`
- Wrong options are **not** embedded. They are stored as plain data only.
- **Answers that point to other options** (found 2026-12-18, fixed
  2026-12-19): some right answers only refer to other options, e.g. AS-27
  "The answers in A) and B)" or « Les réponses A et B sont correctes ». Their
  embedded text carried no meaning, and the facts (here "at least 45 hours of
  flight…") sat in options that were not embedded.
  - Rule: an answer is a reference when, once the letters A–D are removed,
    only filler words remain ("answers", "are correct", « les réponses », « sont
    correctes », "the three factors"…). A letter followed by an apostrophe is
    not an option letter (« D'assurer »). If any content word remains, the
    answer is left as is ("A, C, S", "Aircraft A has a higher flap setting").
  - For such answers the indexer fills `answer_expanded` with the texts of the
    referenced options and embeds it instead of the pointer. The search output
    shows both: `Right answer (D): The answers in A) and B) = <A> ; <B>`.
  - Not expanded, on purpose: "None of the above" / « Aucune des réponses… »
    (embedding the wrong options would point the vector at false statements),
    single letters that refer to a figure, and AS-302 ("All three conditions
    here above", no letters).
  - 72 entries expanded (37 English, 35 French). Measured with eval query q27.
- Embed in batches (e.g. 32 texts per `/api/embed` call).
- Store, per record: the vector (`float[1024]`, in a `sqlite-vec` virtual table)
  and all record fields (in a normal table), joined on `id`.
- The indexer is a separate command, run once (`npm run index`). It rebuilds the
  database from scratch each time (drop and recreate), so it can be re-run
  safely.
- It prints a summary at the end: records read, indexed, skipped, time taken.
- It records the timing and metadata of every run, successful or failed, in
  two places:
  - `logs/index-runs.jsonl`: a history file, one JSON object per line,
    appended and never overwritten. It is committed to git so the history
    is kept in the repository.
  - an `index_info` table (key/value) inside the database that was built, so
    each database says how it was made. The search server can use it to
    check that it embeds queries with the same model as the index.
- Recorded per run:
  - **Run:** start and end time, status (`ok` / `failed`) and error message,
    index type (question + answer or question only), database file and size.
  - **Data:** source file path and SHA-256 fingerprint, records read,
    indexed (French / English), skipped with reasons, characters embedded.
  - **Model:** name, dimensions, batch size, Ollama version, model digest
    (exact version), parameter count, quantization, model size and how much
    of it sat in GPU memory (VRAM).
  - **Software:** git commit of the code (marked if `src/` had uncommitted
    changes), Node.js, SQLite and sqlite-vec versions, CPU model.
  - **Timings (ms):** read and convert, embedding (total, first batch, which
    includes loading the model, and average of the other batches), texts
    per second, writing the database, total.
- Optional learning experiment: a flag to build a second index that embeds the
  **question only**, to compare search quality against question + answer.
- **Result (2026-12-19, 37 eval queries): keep question + answer.**
  - Right entry in the top 5, whatever its score: question + answer 24/25,
    question only 21/25. Question only ranked better on 3 queries and worse on 7.
  - Where question only loses, the key words are in the answer: q09 (the
    answer says "magnetic course"), q27 ("45 hours", in the expanded answer),
    q01 ("AIP"), q21 (signal "V").
  - Question-only scores are higher across the board (mean hit 0.75 against
    0.68) because a user's question resembles a stored question more than a
    question + answer text. Negatives rise too (strongest 0.70 against 0.64),
    so they overlap the real hits even more. Scores from two indexes are not
    comparable: `MIN_SCORE` must be tuned for each index.
  - Best hit rate over all thresholds: question + answer 33/37, question only
    28/37.

## 8. Search and the MCP server

### 8.1 Search function

All retrieval goes through one function, isolated behind interfaces:

```ts
interface Embedder    { embed(texts: string[]): Promise<number[][]> }
interface VectorStore { findSimilar(vector: number[], limit: number, minScore: number): Promise<Match[]> }
```

Version 1 implements these with Ollama and SQLite. The Cloudflare version will
swap in Workers AI and Vectorize/D1 **without changing the MCP layer**.

> Since version 2 (phase 2, 2026-12-19) the search function, the result
> formatting and the tool text live in `src/shared/` (`search-core.ts`,
> `tool-definition.ts`) and are used by both versions; `src/search.ts` only
> wires Ollama and SQLite.

- Score = cosine similarity (1 = identical meaning).
- Results: at most `limit`, and only those with score ≥ `MIN_SCORE`, best first.
- `MIN_SCORE` is **server configuration** (environment variable / config file),
  not a tool parameter. Start at 0.5 and tune it by testing; record the chosen
  value and why.
- **Chosen value: 0.55** (2026-12-18, eval of 37 queries: 25 positive, 12
  negative, question + answer index).
  - Off-topic questions score at most 0.48, so any value above 0.50 drops them.
  - "Hard negatives" (aviation questions the bank cannot answer: prices,
    live weather, careers, booking a medical) score 0.53–0.64. The weakest real
    hits score 0.59–0.64. The two ranges **overlap**, so no threshold separates
    them: 0.60 gives the best hit rate (33/37) but already cuts a real answer
    (q07, 0.587).
  - Rule applied: missing a right answer is worse than returning an irrelevant
    one, because the client's model can discard an irrelevant entry but cannot
    recover a filtered one. So the threshold sits clearly below the weakest
    real hit (margin about 0.04) and only removes clearly unrelated results.
  - Deciding whether a returned entry really answers the question is left to
    the client's model (server instructions: say so when nothing relevant was
    found).
  - Re-check when queries are added to the eval or the index changes.
- **Query rewriting.** The tool description asks the client's model to write
  the query in standard PPL terminology and to search again with other terms
  when the results do not answer the question. Reason: with a student's own
  words ("my body tells me I'm turning in cloud") none of the right entries is
  in the top 30; with the textbook term ("spatial disorientation") they are
  ranks 1 to 4.
- The examples in the tool description must **not** come from the eval queries.
  Otherwise the eval measures how well the client copies the examples, not how
  well it rewrites (seen on 2026-12-18: a local model copied the examples into
  unrelated queries).

### 8.2 MCP server

- Transport: **Streamable HTTP**, endpoint `http://127.0.0.1:8000/mcp`.
- Binds to **127.0.0.1 only**, never `0.0.0.0`. No authentication in version 1:
  nothing outside the PC can reach it.
- Server name: `ppl-search`.
- Server instructions (sent on connect): this server searches the Aviation School PPL question bank; answers must be based on the returned
  entries; cite the entry ID for each fact; say so when nothing relevant was
  found.
- **Labelled grounding rule** (decided 2026-12-18): the client may add general
  knowledge (practical advice, explanations), but only in a separate section
  after the bank-based part, titled "General knowledge (not from the question
  bank)" / « Connaissances générales (hors banque de questions) », with no
  entry IDs. Reason: a strict "bank only" rule makes answers poorer and can
  leave out useful safety advice; mixing both without labels makes answers
  impossible to check. Observed before the rule: for a disorientation question
  the client put general advice (121.5, squawk 7700) first, ahead of the cited
  entries.

### 8.3 The one tool: `search_questions`

Input schema:

| Parameter | Type | Required | Rule |
|---|---|---|---|
| `query` | string | yes | A short exam-style question in standard PPL terminology, French or English (the client rewrites the user's words, see query rewriting in §8.1) |
| `limit` | integer | no | Default 5, min 1, max 10. The server applies the default itself if missing and clamps out-of-range values. |

Description (for the client's model): searches the PPL theory question bank by
meaning, not keywords; returns the closest exam questions with their right
answer; use it for any PPL theory question; cite the returned IDs.

- **Audience** (added 2026-12-18): the description says the users are student
  pilots preparing the PPL theory exam, and that questions phrased as a
  situation ("I am in a cloud…") are usually exam-style scenarios to search
  too. Reason: tested from a neutral folder, the client read « I am in a cloud
  and my body tells me my wings are not levelled » as a possible real
  emergency and answered without calling the tool. In the project folder it
  had called the tool, helped by the folder's context, not by the description.

Output: plain text the client's model can read, one block per match:

```
[AS-509] (fr) Règlementation › OACI Annexe 2 - Règles de l'air — score 0.82
Question : …
Bonne réponse (C) : …
```

- If nothing reaches `MIN_SCORE`: return a clear "no matching questions found"
  message, not an error.
- If Ollama is unreachable: return a clear error message saying the embedding
  service is down.

### 8.4 Hooking up Claude Code

The connection is declared in `.mcp.json` at the root of the repository
(project scope), so any Claude Code session opened in this folder, including
the Claude desktop app, sees it:

```json
{ "mcpServers": { "ppl-search": { "type": "http", "url": "http://127.0.0.1:8000/mcp" } } }
```

With the `claude` command-line tool, the same result is obtained with
`claude mcp add --transport http --scope project ppl-search http://127.0.0.1:8000/mcp`.

Then `/mcp` in Claude Code shows the connection. The server must be running
first (`npm run serve`).

For realistic tests, also add it at **user** level and run `claude` from a
folder that contains nothing about the project (e.g. `Documents`). In the
project folder the client can read `eval/queries.json`, `eval/report.md` and
`requirements.md`, which contain the test questions and their expected IDs:

```
claude mcp add --transport http --scope user ppl-search http://127.0.0.1:8000/mcp
```

## 9. Testing and evaluation

- A local CLI, `npm run search -- "<question>"`, calls the same search function
  without MCP. It is used to check that everything works **with the network
  disconnected**.
  - **Checked on 2026-12-19:** with the Ethernet adapter disabled,
    `npm.cmd run search -- "Que veut dire l'abréviation AIP ?"` returned AS-1
    first (score 0.70) in 295 ms. (In a PowerShell window where scripts are
    blocked, call `npm.cmd` instead of `npm`.)
- A small evaluation file (`eval/queries.json`): 37 queries (25 positive, 12
  negative) written in my own words, each with the ID(s) of the entries that should come back. Mix
  French and English, and some cross-language cases.
- Each query lists **all** entries that would answer it, in both languages
  (a French question and its English version have different IDs). A query
  passes if **any** of them is in the top 5.
- Negative cases: a few queries with an empty `expected` list (questions the
  bank cannot answer, or off-topic ones). They pass if nothing scores
  ≥ `MIN_SCORE`. They keep `MIN_SCORE` from being tuned too low.
- `npm run eval` reports, per query, whether an expected ID is in the top 5, and
  an overall hit rate. Used to tune `MIN_SCORE` and to compare the two indexes
  (section 7).

### 9.0 Comparison: no RAG at all (2026-12-19)

Question: for personal local use, would giving Claude the bank file directly
have worked as well? Test with `claude -p` in a folder containing only
`questions_PPL_AS.json`, no MCP server, only the Read/Grep/Glob tools
("agentic search": Claude greps the file itself), on 8 eval queries (q01, q07,
q09, q12, q16, q21, q27, q33).

- **Quality: as good or better.** 8/8 found the expected entries, including
  q12 (paraphrase) and q27 (it read the options of AS-27 directly). For the
  negative q33 it said clearly that the bank does not answer it, where the RAG
  returned entries above `MIN_SCORE`.
- **Cost: higher.** 5 to 10 steps and 160,000 to 380,000 input tokens per
  question, 15 to 30 s. With the RAG (q12 and q27, same set-up but only
  `ppl-search`): 3 to 4 steps, about 90,000 input tokens, 10 to 15 s. Most of
  the 90,000 is Claude Code's own fixed overhead, repeated at each step; the
  search results themselves are about 1,000 tokens.
- **Limits of the no-RAG approach:** it needs a strong client model (Claude;
  a small local model could not do it), it needs file access (not available
  to a claude.ai connector), and its cost grows with the size of the sources.
- **Conclusion:** for one person on one PC with Claude, the RAG is not needed
  for quality. It brings lower cost per question, exact IDs from the
  database, a service usable from claude.ai and Cloudflare later, and the
  learning that was the goal of the project.

### 9.1 Optional experiment: hybrid search (FTS5)

Embeddings capture the overall meaning of a sentence but are weak on exact
terms, especially acronyms and codes (AIP, ARC, QDR, QFE). Example found while
testing: for « Que veut dire l'abréviation AIP ? » the French entry that spells
out the acronym (AS-17615) only ranked 9th.

- Add a keyword index with **SQLite FTS5** (full-text search, built into
  SQLite, works offline) on the question, options and right answer.
- Combine both result lists, for example with Reciprocal Rank Fusion (each
  entry scores `1 / (60 + rank)` in each list; the scores are added).
- Keep it behind the same `search()` function and a configuration switch, so
  the MCP layer does not change.
- Keep it only if `npm run eval` shows a better hit rate than vector search
  alone.
- After version 1 works; not required for version 1.

**Result (2026-12-19): not adopted. Vector search stays the default.**

What was built (off by default, kept for later experiments):
- `fts_questions`, an FTS5 table on the question and the right answer (the
  same text as the vectors; the wrong options are left out so that a keyword
  in a wrong option does not attract the query). Tokenizer `unicode61
  remove_diacritics 2`. Built by `npm run index`, or in 40 ms on an existing
  database by `npm run index:keywords`.
- `src/keywords.ts` turns the query into an FTS5 query: words of 2+ letters,
  accents removed, French and English stop words dropped, each word quoted
  and joined with OR. Ranking by BM25.
- Fusion: 30 candidates from each list, weighted RRF `w / (60 + rank)`. The
  `MIN_SCORE` filter still uses each entry's cosine score, so the scores shown
  keep their meaning.
- Switches: `SEARCH_MODE=hybrid`, `KEYWORD_WEIGHT` (default 1);
  `npm run eval -- --hybrid` writes `eval/report-hybrid.md`.

Eval (37 queries, MIN_SCORE 0.55; q15 now also lists its English twins
AS-2644 and AS-2641, found during this test):

| Mode | Hit rate |
|---|---|
| vector only | 31 / 37 |
| hybrid, keyword weight 1 | 30 / 37 |
| hybrid, keyword weight 0.5 | 30 / 37 |
| hybrid, keyword weight 0.3 | 29 / 37 |

- Gained: q32 (negative) passes at weight 1 and 0.5; q08, q09, q11 rank
  higher at weight 0.5.
- Lost at every weight: **q04** and **q27**, both **cross-language** (English
  query with French answers, French query with an English-only answer).
  Keywords only match in the query's language, so the keyword list fills with
  same-language look-alikes. In RRF, adjacent vector ranks differ very little
  (1/61 vs 1/62), so any entry present in BOTH lists overtakes the vector
  rank 1, even with a small keyword weight. An entry in the other language can
  never get that bonus.
- AIP (q01) was already rank 1 with vectors alone, so keywords added nothing
  there.
- Ideas if this is tried again: search keywords in both languages (translate
  the query terms), or use keywords only to add candidates the vectors missed,
  never to reorder the vector top 5.

## 10. Out of scope for version 1

- Website or HTML pages per question (the `url` field stays empty).
- Authentication, remote access, deployment.
- Quiz/test generation tool.
- Answer generation by a local model (e.g. Llama 3.2 3B). Possible later
  experiment; not part of this server.
- Other question sources and de-duplication between sources.

## 10.1 Later: remote access to the local server (not version 1)

> **Superseded on 2026-12-19** by `requirements-v2.md`: everything runs on
> Cloudflare (embeddings included), so no tunnel to the PC is needed. Login
> is with Google instead of GitHub, because the other users may not have a
> GitHub account. Kept below as the history of the decision.

Decided 2026-12-19: after version 1, make the server usable away from the PC,
from **Claude Code and claude.ai** (web, mobile), for Patrick only at first.

- **Transport: Cloudflare Tunnel** (`cloudflared` on the PC). The PC opens an
  outgoing connection to Cloudflare: no port opened on the router, no dynamic
  DNS, HTTPS provided by Cloudflare. The server stays bound to `127.0.0.1`.
- **Public host name**, e.g. `ppl.<domain>`, added to the server's allowed
  hosts (DNS-rebinding protection), otherwise requests get 403.
- **Authentication: OAuth.** A claude.ai connector is called from Anthropic's
  servers, not from the user's browser, and cannot send custom headers, so a
  Cloudflare Access service token is not enough. OAuth works for both
  claude.ai and Claude Code, so one mechanism covers both. Options to compare
  when this starts: OAuth in the Node server (the MCP SDK has auth helpers),
  or a Cloudflare Worker with Cloudflare's OAuth provider library in front of
  the tunnel (closer to §11).
- **Limits:** works only while the PC is on, with Ollama and `npm run serve`
  running.
- **Before anyone other than Patrick gets access:** the Aviation School's agreement (see §11), since the server then publishes the bank.
- Check the current claude.ai documentation on custom connectors (supported
  auth, plan requirements) before building.

## 11. Later: moving to Cloudflare (not now)

> **Started on 2026-12-19:** see `requirements-v2.md`. One correction to the
> table below: "same 1024 dimensions, so vectors are compatible" is not
> enough. Version 2 re-computes every vector with Workers AI, because the
> query and the index must come from the same implementation of the model.

Keep these in mind so version 1 doesn't block them:

| Local (v1) | Cloudflare (later) |
|---|---|
| Ollama `bge-m3` | Workers AI `@cf/baai/bge-m3` (same model, same 1024 dimensions, so vectors are compatible) |
| sqlite-vec vectors | Vectorize index, 1024 dimensions, cosine metric; `subject` and `language` as metadata for filtering |
| SQLite record table | D1 table, same columns, keyed on the same `id` |
| Node MCP server on 127.0.0.1 | Worker exposing the same `search_questions` tool over Streamable HTTP |
| No auth | Bearer token for a few users, or OAuth (Cloudflare's OAuth provider library) for a public connector |
| — | Question pages on Cloudflare Pages behind Cloudflare Access; fill `url` so answers can link to them |

Notes:
- Vectorize and Workers AI don't run locally; Wrangler connects to the real
  services. That is why version 1 uses SQLite and Ollama instead.
- Before putting the question bank online, check with the Aviation School that they agree.
