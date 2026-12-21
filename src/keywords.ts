// Keyword search helpers for the hybrid experiment (requirements §9.1).
//
// The keyword index is an SQLite FTS5 table ("full-text search"). It finds
// entries that contain the same WORDS as the query, and ranks them with BM25:
// rare words (AIP, QFE, CAVOK) weigh much more than common ones (aircraft).
// This complements the vector search, which matches MEANING but is weak on
// exact terms, acronyms and codes.

// Words that carry no meaning for a search, in French and English. Without
// this list, "what is the…" would match thousands of entries.
const STOPWORDS = new Set(
  (
    // English
    "a an the and or but if then than so of to in on at by for with from into onto about over under " +
    "is are was were be been being am do does did done have has had having will would shall should can " +
    "could may might must it its this that these those there here what which who whom whose when where " +
    "why how i me my mine we us our you your he him his she her they them their not no yes all any some " +
    "each every both very too also just only as up down out off again more most much many such own same " +
    "other another get got make made use used one two way need want know think tell please my " +
    // French
    "le la les l un une des du de d au aux et ou mais donc or ni car si que qu qui quoi quel quelle " +
    "quels quelles lequel laquelle lesquels lesquelles dont où ce cet cette ces c ça cela ceci il elle " +
    "ils elles on je j me m moi tu te t toi nous vous se s son sa ses leur leurs mon ma mes ton ta tes " +
    "notre nos votre vos est sont être été suis es sommes êtes était étaient sera seront a ai as ont avoir " +
    "eu avait fait faire faut doit dois doivent peut peux peuvent pour par sur sous dans en avec sans " +
    "chez vers entre comme plus moins très trop aussi bien ne pas n y quand comment pourquoi combien " +
    "veut dire voir"
  ).split(" "),
);

/** Lower case and accents removed: "Réchauffage" -> "rechauffage". */
function normalise(word: string): string {
  return word.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

const STOP_NORMALISED = new Set([...STOPWORDS].map(normalise));

/**
 * Turns a question in plain words into an FTS5 query.
 *   "Que veut dire l'abréviation AIP ?" -> "abreviation" OR "aip"
 * Each word is quoted, so FTS5 never reads it as an operator (AND, NOT, NEAR…)
 * and punctuation in the user's text cannot break the query.
 * Returns null when no meaningful word is left.
 */
export function toFtsQuery(text: string): string | null {
  const words = (text.match(/[\p{L}\p{N}]+/gu) ?? [])
    .map(normalise)
    .filter((w) => w.length >= 2 && !STOP_NORMALISED.has(w));
  const unique = [...new Set(words)];
  return unique.length ? unique.map((w) => `"${w}"`).join(" OR ") : null;
}
