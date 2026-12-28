/**
 * Which process doc answers a plain question about how a brand's work is done.
 *
 * People ask in their own words ("where does R2 go"), so this matches the
 * words of the question against each doc's title, use_when, and headings, and
 * the workstream the question names. It is pure: the caller has already been
 * allowed to read the list (see process-docs.ts).
 *
 * Two rules matter more than the score:
 *   - a question that names a workstream never leads to another workstream's
 *     doc, and gets that workstream's "no process doc yet" note when it has one;
 *   - a weak match is no match. Search then answers as it always has.
 */

export interface ProcessListingDoc {
  id: string;
  /** Quoted as data, like use_when, labels, and notes (see shapeRulesSection). */
  title: string;
  use_when: string;
  /** Workstream ids, or ["all"]. */
  workstreams: string[];
}

export interface ProcessGap {
  workstream: string;
  label: string;
  note: string;
}

export interface ProcessListing {
  docs: ProcessListingDoc[];
  workstreams: Array<{ id: string; label: string }>;
  /** Workstreams with no process doc of their own yet. */
  gaps: ProcessGap[];
}

export interface ProcessDocMatch {
  doc: ProcessListingDoc;
  score: number;
  /** The question's words found in this doc. */
  matched: string[];
}

export interface ProcessMatch {
  docs: ProcessDocMatch[];
  gaps: ProcessGap[];
  /** The question names a workstream, so the docs are already the right one's. */
  namesWorkstream: boolean;
  /** The best doc holds every word asked about, so reading further cannot improve on it. */
  complete: boolean;
}

const MAX_DOC_MATCHES = 3;
/** Words of the question that are scored, as in brand_search's own ranking. */
const MAX_TERMS = 32;
/** A runner-up is shown only when it scores close to the best doc. */
const RUNNER_UP_SHARE = 0.6;
/** Share of the question's words, weighted by rarity, that a good match covers. */
const MIN_COVERAGE = 0.5;
/** The same, once the question has named the doc's workstream. Two shared words are then enough too. */
const MIN_COVERAGE_IN_WORKSTREAM = 0.3;
/** The title names the doc, use_when says what it is for, and a heading only what is in it. */
const FIELD_WEIGHT = { title: 3, useWhen: 2, headings: 1.5 } as const;
const OWN_WORKSTREAM_BONUS = 3;

/** Words that say nothing about which doc is meant. "who" does: it asks for an owner. */
const GLUE = new Set(
  (
    "a about after an and any are as at be been before brand by can could did do does each for from get give go goes " +
    "going had has have how i if in into is it its let look make many me much my new of off on or our out please " +
    "process put should show so some start starts supposed tell that the their them then there these they this those to " +
    "up us use used using was we were what when where which will with workflow would you your"
  ).split(" "),
);

/**
 * What brand_search and the brand runtime answer themselves. A process doc that
 * touches on them is not their source, so a question about one of these leads
 * to a process doc only when it also uses a word from PRODUCTION_WORDS.
 */
const BRAND_SUBJECTS = [
  "voice", "tone", "audience", "persona", "narrative", "positioning", "message", "messaging", "tagline",
  "claim", "proof", "stat", "statistic", "logo", "color", "font", "typography",
];
const PRODUCTION_WORDS = [
  "process", "workflow", "round", "batch", "layout", "stage", "template", "field", "tab", "handoff",
];

/** Words people swap for one another when they ask about production work. */
const SAME_MEANING = [
  ["layout", "lay", "laid", "structure", "format"],
  ["size", "length", "long", "character", "limit", "dimension", "count"],
  ["stage", "step", "phase", "status"],
  ["round", "revision", "revise", "version"],
  ["doc", "document"],
  // "Who approves", "who signs off", and "who owns" all ask whose call it is.
  ["owner", "own", "who", "responsible", "approve", "approver", "approval", "reviewer", "sign", "signoff"],
];

/** Plurals and verb endings off, so "stages", "drafting", and "approves" meet their stems. */
function stem(word: string): string {
  if (word.length <= 3 || /\d/.test(word)) return word;
  let out = word;
  if (out.endsWith("ies")) out = `${out.slice(0, -3)}y`;
  else if (out.endsWith("s") && !/(ss|us|is)$/.test(out)) out = out.slice(0, -1);
  if (out.length > 5 && out.endsWith("ing")) out = out.slice(0, -3);
  else if (out.length > 4 && out.endsWith("ed")) out = out.slice(0, -2);
  if (out.length > 4 && out.endsWith("e")) out = out.slice(0, -1);
  return out.replace(/([bdgmnprt])\1$/, "$1");
}

const MEANING = new Map(
  SAME_MEANING.flatMap((group) => group.map((word) => [stem(word), stem(group[0])] as const)),
);

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);
}

/** The subject words of a text, stemmed and with same-meaning words merged, each with the word used. */
function subjectOf(text: string, ignored: ReadonlySet<string>): Map<string, string> {
  const subject = new Map<string, string>();
  for (const word of words(text)) {
    if (GLUE.has(word) || ignored.has(word)) continue;
    const term = termOf(word);
    if (!subject.has(term)) subject.set(term, word);
  }
  return subject;
}

function termsOf(text: string, ignored: ReadonlySet<string>): string[] {
  return [...subjectOf(text, ignored).keys()];
}

const termOf = (word: string) => MEANING.get(stem(word)) ?? stem(word);
const BRAND_TERMS = new Set(BRAND_SUBJECTS.map(termOf));
const PRODUCTION_TERMS = new Set(PRODUCTION_WORDS.map(termOf));

/** False for a question no process doc should answer: a brand question, or one with no subject. */
export function mayBeAboutProcess(query: string, slug: string): boolean {
  const terms = words(query).map(termOf);
  if (terms.some((term) => BRAND_TERMS.has(term)) && !terms.some((term) => PRODUCTION_TERMS.has(term))) {
    return false;
  }
  return termsOf(query, new Set(words(slug))).length > 0;
}

const SHORT_CAPITALS = /\b[A-Z0-9]{2,4}\b/g;

/** "UX Writing Lab" is also asked for as "UXWL": initials, with short capitals kept whole. */
function acronymOf(label: string): string | null {
  const parts = label.match(/[A-Za-z0-9]+/g) ?? [];
  const acronym = parts
    .map((part) => (part.replace(SHORT_CAPITALS, "") === "" ? part : part[0]))
    .join("")
    .toLowerCase();
  return parts.length > 1 && acronym.length >= 3 ? acronym : null;
}

interface NamedWorkstream {
  id: string;
  /** The words that name it in the question. */
  terms: Set<string>;
}

function workstreamsNamed(
  query: string,
  listing: ProcessListing,
  ignored: ReadonlySet<string>,
): NamedWorkstream[] {
  const asked = new Set(termsOf(query, ignored));
  const askedWords = new Set(words(query));
  return listing.workstreams.flatMap(({ id, label }) => {
    const all = termsOf(label, ignored);
    // "writing lab" is enough for "UX Writing Lab".
    const telling = termsOf(label.replace(SHORT_CAPITALS, " "), ignored);
    const needed = telling.length > 1 ? telling : all;
    const acronym = acronymOf(label);
    if (acronym && askedWords.has(acronym)) return [{ id, terms: new Set([...all, acronym]) }];
    return needed.length > 0 && needed.every((term) => asked.has(term))
      ? [{ id, terms: new Set(all) }]
      : [];
  });
}

/**
 * Text without the workstreams' names, so a brand question that shares a word
 * with a workstream's name does not match its docs on that word alone. A
 * workstream the question names counts on its own (workstreamsNamed).
 */
function withoutLabels(text: string, listing: ProcessListing): string {
  return listing.workstreams.reduce((rest, { label }) => {
    const pattern = words(label).join("[^a-z0-9]+");
    return pattern ? rest.replace(new RegExp(`\\b${pattern}\\b`, "gi"), " ") : rest;
  }, text);
}

/** The docs, and the "no process doc yet" notes, that answer this question. */
export function matchProcess(
  listing: ProcessListing,
  query: string,
  slug: string,
  headings: ReadonlyMap<string, string[]> = new Map(),
): ProcessMatch {
  const ignored = new Set(words(slug));
  const named = workstreamsNamed(query, listing, ignored);
  const nameTerms = new Set(named.flatMap(({ terms }) => [...terms]));
  const subject = subjectOf(query, ignored);
  const asked = [...subject.keys()].filter((term) => !nameTerms.has(term)).slice(0, MAX_TERMS);

  const docs = listing.docs.map((doc) => {
    const terms = (text: string) => new Set(termsOf(withoutLabels(text, listing), ignored));
    return {
      doc,
      title: terms(`${doc.title} ${doc.id}`),
      useWhen: terms(doc.use_when),
      headings: terms((headings.get(doc.id) ?? []).join("\n")),
    };
  });
  type Indexed = (typeof docs)[number];
  const weightIn = (entry: Indexed, term: string) => {
    if (BRAND_TERMS.has(term)) return 0;
    if (entry.title.has(term)) return FIELD_WEIGHT.title;
    if (entry.useWhen.has(term)) return FIELD_WEIGHT.useWhen;
    return entry.headings.has(term) ? FIELD_WEIGHT.headings : 0;
  };

  // A word few docs hold says more, and one no doc holds says the question is about something else.
  const holders = (term: string) => docs.filter((entry) => weightIn(entry, term) > 0).length;
  const rarity = new Map(
    asked.map((term) => [term, Math.log(1 + docs.length / Math.max(holders(term), 0.5))] as const),
  );
  const weigh = (terms: string[]) => terms.reduce((sum, term) => sum + (rarity.get(term) ?? 0), 0);
  const total = weigh(asked);

  const namedIds = new Set(named.map(({ id }) => id));
  const ranked = docs.map((entry) => {
    const matched = asked.filter((term) => weightIn(entry, term) > 0);
    const own = entry.doc.workstreams.some((id) => namedIds.has(id));
    const score =
      matched.reduce((sum, term) => sum + (rarity.get(term) ?? 0) * weightIn(entry, term), 0) +
      (own ? OWN_WORKSTREAM_BONUS : 0);
    // One shared word is a match only when it is the whole question and the doc
    // is plainly about it, or is the only one with a heading on it.
    const plainlyAbout = (term: string) =>
      entry.title.has(term) ||
      (entry.headings.has(term) && (entry.useWhen.has(term) || holders(term) === 1));
    const coverage = total > 0 ? weigh(matched) / total : 0;
    return {
      doc: entry.doc,
      own,
      score: Math.round(score * 100) / 100,
      matched,
      coverage,
      good:
        coverage >= MIN_COVERAGE &&
        (matched.length > 1 || (asked.length === 1 && matched.some(plainlyAbout))),
      goodInWorkstream: coverage >= MIN_COVERAGE_IN_WORKSTREAM || matched.length > 1,
    };
  });

  // With one good match, another doc that shares two words is worth showing too.
  const anyGood = ranked.some((entry) => entry.good);
  const good = ranked
    .filter((entry) => {
      if (named.length === 0) return entry.good || (anyGood && entry.matched.length > 1);
      // Only a workstream's name: its own docs are the answer.
      if (asked.length === 0) return entry.own;
      return entry.goodInWorkstream && (entry.own || entry.doc.workstreams.includes("all"));
    })
    .sort((a, b) => b.score - a.score);

  // Another workstream's doc on the same subject shows this is a question about
  // process, so the missing doc is the answer, unless the workstream's own docs
  // cover this one anyway.
  const missing =
    (asked.length === 0 || ranked.some((entry) => entry.goodInWorkstream)) &&
    !good.some((entry) => entry.own && entry.coverage >= MIN_COVERAGE);

  return {
    docs: good
      .filter((entry) => entry.score >= good[0].score * RUNNER_UP_SHARE)
      .slice(0, MAX_DOC_MATCHES)
      .map(({ doc, score, matched }) => ({
        doc,
        score,
        matched: matched.map((term) => subject.get(term) ?? term),
      })),
    gaps: missing ? listing.gaps.filter((gap) => namedIds.has(gap.workstream)) : [],
    namesWorkstream: named.length > 0,
    complete: good.length > 0 && good[0].matched.length === asked.length,
  };
}
