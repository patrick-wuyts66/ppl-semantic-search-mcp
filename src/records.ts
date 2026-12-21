// Turns raw entries from the JSON file into named records (requirements §6),
// and builds the text that will be embedded for each record (§7).

/** One entry of the source file: 11 strings, no field names. */
export type RawEntry = string[];

/** A named record: what we store in the database and return from searches. */
export interface QuestionRecord {
  id: string; // "AS-509": source prefix + original ID, stable forever
  source: string; // "AS"
  source_id: string; // "509"
  language: "fr" | "en";
  subject: string;
  subtopic: string;
  question: string;
  options: { A: string; B: string; C: string; D: string };
  correct_letter: "A" | "B" | "C" | "D";
  correct_answer: string; // the full text of the right option
  // When the right answer only points to other options ("Answers A and B are
  // correct"), the texts of those options, joined by " ; ". Otherwise null.
  answer_expanded: string | null;
  explanation: string | null;
  url: string | null; // reserved for a question page later
}

const LETTERS = ["A", "B", "C", "D"] as const;
type Letter = (typeof LETTERS)[number];

// Filler words that may surround the letters in a "reference" answer, in
// English and French. If anything else is left once these and the letters are
// removed, the answer has its own content and is NOT a reference.
const FILLER = new Set(
  (
    "answers answer are is both correct the in all cases three methods valid conditions condition necessary documents " +
    "factors mentioned functions described ensure that met for reasons and or " +
    "les la le des de d en réponses réponse propositions proposition sont est correctes correcte deux trois " +
    "fonctions énoncées assurer affections actions envisager opérations effectuer raisons pour données " +
    "facteurs cités modes par causes aux avec que remplies et ou"
  ).split(" "),
);

/**
 * Finds the options a "reference" answer points to, or null if it is not one.
 *   "The answers in A) and B)"            -> ["A", "B"]
 *   "Les réponses A, B et C sont correctes" -> ["A", "B", "C"]
 *   "A, C, S" (transponder modes)          -> null ("s" is not a filler word)
 *   "Aircraft A has a higher flap setting" -> null (content words remain)
 *   "None of the above is correct"         -> null (on purpose: see §7)
 */
export function referencedLetters(answer: string, correctLetter: Letter): Letter[] | null {
  // Standalone capital letters A-D: not part of a word ("AIP", "Avion"), and
  // not followed by an apostrophe (French elision: "D'assurer" is not option D).
  const found = answer.match(/(?<![\p{L}\p{N}])[A-D](?![\p{L}\p{N}'’])/gu) ?? [];
  const letters = [...new Set(found)] as Letter[];
  if (letters.length < 2 || letters.includes(correctLetter)) return null;

  // Remove the letters, digits and punctuation, then check what words remain.
  const rest = answer
    .replace(/(?<![\p{L}\p{N}])[A-D](?![\p{L}\p{N}'’])/gu, " ")
    .toLowerCase()
    .replace(/[^\p{L}]+/gu, " ")
    .trim();
  const words = rest ? rest.split(" ") : [];
  return words.every((w) => FILLER.has(w)) ? letters.sort() : null;
}

/**
 * Converts one raw entry. Returns either a record, or the reason it was skipped.
 * We never throw here: one bad entry must not stop the whole indexing run.
 */
export function toRecord(raw: RawEntry): { record: QuestionRecord } | { skipped: string } {
  // trim() removes spaces and line breaks at both ends; the wording is kept.
  const f = (i: number) => (raw[i] ?? "").trim();

  if (raw.length < 10) return { skipped: `has ${raw.length} fields, expected 11` };

  const sourceId = f(0);
  if (!sourceId) return { skipped: "empty ID" };

  const lang = f(1).toLowerCase();
  if (lang !== "fr" && lang !== "en") return { skipped: `unknown language "${f(1)}"` };

  const letter = f(9).toUpperCase();
  const letterIndex = LETTERS.indexOf(letter as (typeof LETTERS)[number]);
  if (letterIndex === -1) return { skipped: `answer letter "${f(9)}" is not A-D` };

  const options = { A: f(5), B: f(6), C: f(7), D: f(8) };
  const correctAnswer = options[LETTERS[letterIndex]!];
  if (!correctAnswer) return { skipped: `answer ${letter} points to an empty option` };

  const question = f(4);
  if (!question) return { skipped: "empty question" };

  // "Answers A and B are correct": keep the facts of A and B, not the pointer.
  const refs = referencedLetters(correctAnswer, LETTERS[letterIndex]!);
  const refTexts = refs?.map((l) => options[l]).filter((t) => t.length > 0) ?? [];
  const answerExpanded = refs && refTexts.length === refs.length ? refTexts.join(" ; ") : null;

  return {
    record: {
      id: `AS-${sourceId}`,
      source: "AS",
      source_id: sourceId,
      language: lang,
      subject: f(2),
      subtopic: f(3),
      question,
      options,
      correct_letter: LETTERS[letterIndex]!,
      correct_answer: correctAnswer,
      answer_expanded: answerExpanded,
      explanation: f(10) || null, // "" becomes null
      url: null,
    },
  };
}

/**
 * The text that becomes the vector.
 *
 * - Main index: question + right answer. A user's question often contains
 *   words of the answer ("what does AIP mean?"), so including the answer helps.
 * - Question-only index: the experiment of §7, to measure that effect.
 *
 * The labels follow the record's language so the text reads naturally.
 * Wrong options are never embedded: they would pull the vector towards
 * meanings that are false.
 */
export function textToEmbed(r: QuestionRecord, questionOnly = false): string {
  // For "Answers A and B are correct", embed the texts of A and B instead.
  const answer = r.answer_expanded ?? r.correct_answer;
  if (r.language === "fr") {
    return questionOnly ? `Question : ${r.question}` : `Question : ${r.question}\nRéponse : ${answer}`;
  }
  return questionOnly ? `Question: ${r.question}` : `Question: ${r.question}\nAnswer: ${answer}`;
}

/**
 * Reads the source file and converts every entry, skipping (and reporting)
 * bad entries and duplicate IDs. Shared by the local indexer (version 1) and
 * the Cloudflare upload script (version 2), so both index the same records.
 */
export function loadRecords(rawEntries: RawEntry[]): { records: QuestionRecord[]; skipped: string[] } {
  const records: QuestionRecord[] = [];
  const skipped: string[] = [];
  const seenIds = new Set<string>();
  rawEntries.forEach((entry, i) => {
    const result = toRecord(entry);
    if ("skipped" in result) {
      skipped.push(`entry #${i} (ID ${entry[0] ?? "?"}): ${result.skipped}`);
    } else if (seenIds.has(result.record.id)) {
      skipped.push(`entry #${i}: duplicate ID ${result.record.id}`);
    } else {
      seenIds.add(result.record.id);
      records.push(result.record);
    }
  });
  return { records, skipped };
}
