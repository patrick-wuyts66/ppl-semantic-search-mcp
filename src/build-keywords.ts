// Builds (or rebuilds) the FTS5 keyword index in an existing database, without
// re-computing the embeddings (requirements §9.1). Run with:
//   npm run index:keywords                    -> db/ppl.db
//   npm run index:keywords -- --question-only -> db/ppl-question-only.db
//
// `npm run index` also builds it; this script is for databases built before
// the keyword index existed, and takes seconds instead of minutes.

import { config } from "./config.js";
import { openDatabase, rebuildKeywordIndex } from "./sqlite-store.js";

const dbFile = process.argv.includes("--question-only") ? config.dbPathQuestionOnly : config.dbPath;
const db = openDatabase(dbFile);
const start = performance.now();
rebuildKeywordIndex(db);
const { n } = db.prepare("SELECT count(*) AS n FROM fts_questions").get() as { n: number };
console.log(`Keyword index built in ${dbFile}: ${n} entries, ${Math.round(performance.now() - start)} ms`);
db.close();
