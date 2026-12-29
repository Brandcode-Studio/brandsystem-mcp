/**
 * How brand_search leads to a brand's internal process docs.
 *
 * People ask "how do we lay out a copy round", never for a tool or a section,
 * so a search by someone who may read the process docs puts the matching doc
 * first, with the call that reads it. A question that is not plainly about the
 * work keeps the brand's own hits, and at most a next step names the doc.
 *
 * Who may read them is Brandcode Studio's decision, asked fresh for this
 * person on every search, exactly as brand_runtime section='process' asks.
 * Nothing is kept between searches. A refusal, a failure, a timeout, a brand
 * with no process docs, and a question no doc answers all come back as null,
 * so the search result can never show which of them it was.
 */
import {
  matchProcess,
  mayBeAboutProcess,
  type ProcessGap,
  type ProcessListing,
  type ProcessListingDoc,
  type ProcessMatch,
} from "./process-match.js";
import { askingPerson, fetchHostedRules, upstreamRead } from "./rules-fetcher.js";
import { shapeRulesSection } from "./runtime-shape.js";
import type { HostedBrandContext } from "./types.js";
import { logUpstreamFailure } from "./upstream-errors.js";

/** The whole lookup, started beside the package load; search never waits longer for it. */
export const PROCESS_LOOKUP_TIMEOUT_MS = 2_500;
/** Most docs whose headings one search reads. */
const MAX_HEADING_READS = 10;

export const PROCESS_INTERNAL_STEP =
  "These docs are internal to the team that runs this brand's work: do not quote them in anything a client or the public will see";

/** On every search result, whoever asks and whatever they searched. */
export const PROCESS_POINTER_STEP =
  "If the question is about how the work is done (copy rounds, layouts, batches, templates, hand-offs, who approves what), brand knowledge does not answer it: brand_runtime with slice='rules' and section='process' does, for the team that runs this brand's work";

/**
 * For a doc that may answer the question, or a caller who asked for proof or
 * assets by mode: the brand's own hits stand, and this follows the pointer.
 */
const processHintStep = (title: string, call: string) =>
  `For that kind of question, the internal process doc ${title} may be the one: ${call}`;

/** Label and note arrive quoted as data. */
export function processGapStep(label: string, note: string): string {
  return `Tell the person there is no process doc for ${label} yet, and pass this note on: ${note}`;
}

type Rec = Record<string, unknown>;

function rows(value: unknown): Rec[] {
  return Array.isArray(value)
    ? value.filter((row): row is Rec => !!row && typeof row === "object" && !Array.isArray(row))
    : [];
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** Rejects when the signal fires, even if the work ignores it. */
function until<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** One process answer, cleaned and quoted by the same code as brand_runtime's, or null. */
async function readProcess(
  context: HostedBrandContext,
  signal: AbortSignal,
  id?: string,
): Promise<Rec | null> {
  const result = await until(
    signal,
    fetchHostedRules({
      ...upstreamRead(context),
      ...askingPerson(context),
      section: "process",
      id,
      signal,
    }),
  );
  if (result.status !== "ok") return null;
  return shapeRulesSection(result.body, {
    section: "process",
    id: id ?? null,
    part: null,
    workstream: null,
  });
}

function listingFrom(shaped: Rec | null): ProcessListing | null {
  const content = shaped?.content;
  if (!content || typeof content !== "object") return null;
  const list = content as Rec;
  return {
    docs: rows(list.docs).map((doc) => ({
      id: text(doc.id),
      title: text(doc.title),
      use_when: text(doc.use_when),
      workstreams: Array.isArray(doc.workstreams) ? doc.workstreams.map(text) : [],
    })),
    workstreams: rows(list.workstreams).map((row) => ({ id: text(row.id), label: text(row.label) })),
    gaps: rows(list.no_process_yet).map((row) => ({
      workstream: text(row.workstream),
      label: text(row.label) || text(row.workstream),
      note: text(row.note) || "none given",
    })),
  };
}

/** A doc's own headings, or its parts' when it is too long to come whole. */
function headingsOf(shaped: Rec | null): string[] {
  const own = text(shaped?.content)
    .replace(/^(```|~~~)[\s\S]*?^\1/gm, "")
    .match(/^#{1,6} .+$/gm);
  return own ?? rows(shaped?.parts).map((part) => text(part.heading));
}

async function readHeadings(
  context: HostedBrandContext,
  signal: AbortSignal,
  docs: ProcessListingDoc[],
): Promise<Map<string, string[]>> {
  const read = await Promise.allSettled(
    docs
      .slice(0, MAX_HEADING_READS)
      .map(async ({ id }) => [id, headingsOf(await readProcess(context, signal, id))] as const),
  );
  return new Map(read.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])));
}

export interface ProcessAnswer {
  match: ProcessMatch;
  listing: ProcessListing;
}

/** The process docs that answer this question for this person, or null. Never throws. */
export async function findProcessAnswer(
  context: HostedBrandContext,
  query: string,
): Promise<ProcessAnswer | null> {
  const { personKey, vouchedPersonId } = askingPerson(context);
  // Studio serves these to a person it can name, so without one there is nothing to ask.
  if (!personKey && !vouchedPersonId) return null;
  if (!mayBeAboutProcess(query, context.slug)) return null;
  const signal = AbortSignal.timeout(PROCESS_LOOKUP_TIMEOUT_MS);
  const answers = (match: ProcessMatch) => match.docs.length > 0 || match.gaps.length > 0;
  try {
    const listing = listingFrom(await readProcess(context, signal));
    if (!listing) return null;
    let match = matchProcess(listing, query, context.slug);
    if (!match.complete) {
      // The list's one-line summaries leave some questions to the docs' headings.
      const headings = await readHeadings(context, signal, listing.docs);
      match = matchProcess(listing, query, context.slug, headings);
    }
    return answers(match) ? { match, listing } : null;
  } catch (err) {
    logUpstreamFailure("process docs lookup", context.slug, err);
    return null;
  }
}

const readCall = (selector: Record<string, string>) => ({
  tool: "brand_runtime",
  arguments: { slice: "rules", section: "process", ...selector },
});

function gapHit(gap: ProcessGap) {
  return {
    id: `process-gap:${gap.workstream}`,
    title: `No process doc yet for ${gap.label}`,
    source_type: "process_gap" as const,
    source_kind: "process_gap",
    source_class: "process_doc",
    audience: "internal",
    workstreams: [gap.workstream],
    excerpt: gap.note,
    score: null,
    confidence: null,
    citation: null,
    reasons: ["The question names this workstream, and nobody has written its process down"],
    read_with: readCall({ workstream: gap.workstream }),
  };
}

function docHit({ doc, score, matched }: ProcessMatch["docs"][number]) {
  return {
    id: `process:${doc.id}`,
    title: doc.title,
    source_type: "process_doc" as const,
    source_kind: "process_doc",
    source_class: "process_doc",
    audience: "internal",
    workstreams: doc.workstreams,
    excerpt: doc.use_when,
    score,
    confidence: null,
    citation: null,
    reasons: [
      matched.length > 0
        ? `Internal process doc that matches: ${matched.join(", ")}`
        : "Internal process doc for the workstream the question names",
    ],
    read_with: readCall({ id: doc.id }),
  };
}

export type ProcessHit = ReturnType<typeof gapHit> | ReturnType<typeof docHit>;

/**
 * The hits an answer adds to a search result, and the steps about process docs:
 * no hits and only the neutral pointer when there is no answer.
 *
 * Hits lead the result, so they are kept for a question that is plainly about
 * the work, or is only a workstream's name. `factsOnly` says the caller asked
 * for proof or assets by mode, which a process doc is not.
 */
export function processResult(
  answer: ProcessAnswer | null,
  { limit, factsOnly = false }: { limit: number; factsOnly?: boolean },
): { hits: ProcessHit[]; steps: string[] } {
  if (!answer) return { hits: [], steps: [PROCESS_POINTER_STEP] };
  const { match, listing } = answer;
  const leads = !factsOnly && match.basis !== "maybe";
  const gaps = match.gaps.slice(0, leads ? limit : undefined);
  const docs = match.docs.slice(0, leads ? limit - gaps.length : undefined);
  const hits = leads ? [...gaps.map(gapHit), ...docs.map(docHit)] : [];
  const best = docs[0]?.doc;
  const gapSteps = gaps.map((gap) => processGapStep(gap.label, gap.note));
  const call = best && `call brand_runtime with slice='rules', section='process', and id='${best.id}'`;
  const docSteps: string[] = [];
  if (best && call) {
    if (gaps.length > 0) docSteps.push(`The process doc ${best.title} may still help there: ${call}`);
    else if (leads && match.basis === "work") {
      docSteps.push(`Read the process doc ${best.title} before you answer or look anywhere else: ${call}`);
    } else docSteps.push(processHintStep(best.title, call));
    if (!match.namesWorkstream && !best.workstreams.includes("all")) {
      const labels = best.workstreams.map(
        (id) => listing.workstreams.find((entry) => entry.id === id)?.label ?? id,
      );
      docSteps.push(
        `That doc covers only ${labels.join(" and ")}: if the person is working in another workstream, do not borrow it; call section='process' without an id to see what that workstream has`,
      );
    }
  }
  const steps = [...gapSteps, ...docSteps, PROCESS_INTERNAL_STEP];
  return {
    hits,
    steps:
      leads && match.basis === "work" ? [...steps, PROCESS_POINTER_STEP] : [PROCESS_POINTER_STEP, ...steps],
  };
}
