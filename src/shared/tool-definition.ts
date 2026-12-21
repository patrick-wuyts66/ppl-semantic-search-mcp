// What the client's model sees of the search tool, shared by the local server
// (version 1, src/server.ts) and the Cloudflare Worker (version 2), so both
// behave the same. Pure TypeScript: no Node or Cloudflare imports, so it can
// run in both places.

export const SERVER_NAME = "ppl-search";
export const TOOL_NAME = "search_questions";
export const TOOL_TITLE = "Search the PPL question bank";

export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 10;

/** Applies the default (5) and clamps to 1..10. */
export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.round(limit)));
}

// Sent once, in the "initialize" response. Applies to the whole conversation.
// "Labelled" grounding rule: answers come from the bank and cite it; anything
// else is allowed but must be clearly separated and marked as general knowledge.
export const INSTRUCTIONS = [
  "This server searches the Aviation School (AS) PPL theory question bank (French and English).",
  "Base your answer on the entries it returns, and cite the entry ID (e.g. [AS-509]) for each fact taken from them.",
  "If you add anything that is not in the returned entries (general knowledge, practical advice, explanations),",
  "put it in a separate section after the bank-based part, titled 'General knowledge (not from the question bank)'",
  "or, in French, 'Connaissances générales (hors banque de questions)', and give no entry IDs in that section.",
  "If no returned entry is relevant, say first that the question bank has nothing on it.",
].join(" ");

// The description is read by the client's model (Claude) to decide WHEN to
// call the tool and HOW to write the query. The second part is "query
// rewriting": the search works best with textbook vocabulary, and the client's
// model is good at translating a student's words into it.
// The examples must NOT come from eval/queries.json, or the eval would measure
// how well the model copies the examples rather than how well it rewrites.
export const TOOL_DESCRIPTION = [
  "Searches the PPL theory question bank by meaning, not by keywords.",
  "Returns the closest exam questions with their right answer, and a similarity score (1 = same meaning).",
  "Use it for any PPL theory question (air law, meteorology, navigation, principles of flight, etc.),",
  "in French or English. Cite the returned IDs.",
  "The users are student pilots preparing the PPL theory exam. Questions phrased as a situation",
  "('I am in a cloud…', 'I see a red light…') are usually exam-style scenarios: search the bank for them too.",
  "Write the query as a short exam-style question using standard PPL terminology rather than the user's",
  "exact words: e.g. 'my ears hurt when we come down to land' -> 'ear barotrauma during descent, cause",
  "and remedy'; 'on a hot day the plane needs a much longer runway, why?' -> 'effect of high temperature",
  "and density altitude on take-off distance'.",
  "If the results do not answer the question, search again with other terms (synonyms, the technical",
  "term, the other language) before concluding that the bank has nothing on it.",
].join(" ");

/**
 * Longest accepted query, in characters. An exam-style question is well under
 * 200; the cap stops a client from sending huge texts to embed (each costs
 * Workers AI neurons in version 2) and to log (security-review.md, L1).
 */
export const MAX_QUERY_LENGTH = 500;

export const QUERY_DESCRIPTION = "A short exam-style question in standard PPL terminology, French or English";
export const LIMIT_DESCRIPTION = `How many results, default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}`;
