/**
 * Approved taste captures that the brand's compiled working rules do not hold
 * yet, for brand_runtime slice='rules'.
 *
 * A capture guides work from the moment a reviewer approves it, but it reaches
 * the compiled memories only when someone lands it in the brand's repo and
 * recompiles. Until then the rules slice would not show it, so
 * section='approved-captures' does, and the index and memory index point there.
 *
 * Once landed, the same direction is a compiled memory. The memory names the
 * capture it came from, so a landed capture is left out here even while
 * Studio still serves it as guidance.
 */
import type {
  TasteGuidanceItem,
  TasteGuidanceProjection,
} from "../connectors/brandcode/taste-guidance.js";
import {
  RULES_ID_PATTERN,
  fetchHostedRules,
  type FetchHostedRulesOptions,
} from "./rules-fetcher.js";
import { RULES_CONTENT_MAX_JSON_CHARS } from "./runtime-shape.js";
import {
  TASTE_GUIDANCE_UNTRUSTED_NOTICE,
  TASTE_TEXT_MAX,
  TEMPLATE_REACH_RULE,
  cleanTasteText,
  compactTasteItem,
  isServableTasteItem,
} from "./taste-text.js";

/**
 * Where a compiled memory names a capture it holds: the start of its Source
 * line, or the end of a Reinforced or Revised line. The match is anchored to
 * those lines because capture text can quote another capture's id.
 */
const LANDED_MARKERS = [
  /^\*\*Source:\*\* Hosted taste capture `([a-z0-9-]+)`, captured /gm,
  /^\*\*(?:Reinforced|Revised) \d{4}-\d{2}-\d{2}:\*\* .*\(hosted taste capture `([a-z0-9-]+)`, (?:saved in Studio|approved by) [^()]*\)\.$/gm,
];

const SCAN_CONCURRENCY = 8;
const SCAN_MAX_MEMORIES = 300;
const SCAN_TIMEOUT_MS = 8_000;
const LANDED_CACHE_MAX = 32;

/**
 * Capture ids named by one compiled version's memories. A version never
 * changes and the ids are the same for every reader, so they are kept per
 * version; nothing about a person or a capture's text is.
 */
const landedByVersion = new Map<string, ReadonlySet<string>>();

/** The compiled version to compare with: what one rules answer says about it. */
export interface CompiledMemories {
  manifestId: string | null;
  compiledAt: string | null;
  /** Null when the ids could not be read. */
  memoryIds: string[] | null;
}

export interface UncompiledCaptures {
  items: TasteGuidanceItem[];
  /** False when some memories could not be checked, so an item may already be compiled. */
  checked: boolean;
}

/** Read the version and memory ids from a UCS `index` or `memory-index` answer. */
export function compiledMemoriesOf(body: Record<string, unknown>): CompiledMemories {
  const source = asRecord(body.source);
  const content = asRecord(body.content);
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  const listed = Array.isArray(content?.memoryIds)
    ? content.memoryIds
    : Array.isArray(content?.memories)
      ? content.memories.map((row) => asRecord(row)?.id)
      : null;
  const ids = listed?.filter(
    (id): id is string => typeof id === "string" && RULES_ID_PATTERN.test(id),
  );
  return {
    manifestId: text(source?.manifestId),
    compiledAt: text(source?.compiledAt),
    // A cut list cannot prove that a capture is not compiled.
    memoryIds: ids && body.tooLarge !== true ? ids : null,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

type ReadOptions = Pick<FetchHostedRulesOptions, "ucsBaseUrl" | "ucsServiceToken" | "slug">;

/** Every capture id the compiled memories name. `complete` is false when a memory went unread. */
async function landedCaptureIds(
  compiled: CompiledMemories,
  read: ReadOptions,
): Promise<{ ids: ReadonlySet<string>; complete: boolean }> {
  const version = compiled.manifestId && [read.ucsBaseUrl, read.slug, compiled.manifestId].join("\n");
  const known = version ? landedByVersion.get(version) : undefined;
  if (known) return { ids: known, complete: true };

  const memoryIds = compiled.memoryIds ?? [];
  const queue = memoryIds.slice(0, SCAN_MAX_MEMORIES);
  let complete = compiled.memoryIds !== null && queue.length === memoryIds.length;
  const ids = new Set<string>();
  const signal = AbortSignal.timeout(SCAN_TIMEOUT_MS);
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        signal.throwIfAborted();
        const answer = await fetchHostedRules({ ...read, section: "memory", id, signal });
        const body = answer.status === "ok" ? answer.body : null;
        if (typeof body?.content !== "string" || body.tooLarge === true) complete = false;
        const text = typeof body?.content === "string" ? body.content.replace(/\r\n/g, "\n") : "";
        for (const marker of LANDED_MARKERS) {
          for (const match of text.matchAll(marker)) ids.add(match[1]);
        }
      } catch {
        complete = false;
      }
    }
  };
  await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));

  if (complete && version) {
    if (landedByVersion.size >= LANDED_CACHE_MAX) {
      landedByVersion.delete(landedByVersion.keys().next().value as string);
    }
    landedByVersion.set(version, ids);
  }
  return { ids, complete };
}

/**
 * The approved captures this compiled version does not hold, newest first as
 * Studio lists them. A decision made after the compile cannot be in it, so
 * the memories are read only when an older one has to be checked.
 */
export async function findUncompiledCaptures(
  projection: TasteGuidanceProjection | null,
  compiled: CompiledMemories,
  read: ReadOptions,
): Promise<UncompiledCaptures> {
  const approved = (projection?.guidance ?? []).filter(isServableTasteItem);
  const compiledAt = Date.parse(compiled.compiledAt ?? "");
  const isNewer = (item: TasteGuidanceItem) => Date.parse(item.reviewedAt ?? "") > compiledAt;
  if (approved.every(isNewer)) return { items: approved, checked: true };

  const landed = await landedCaptureIds(compiled, read);
  return {
    items: approved.filter((item) => isNewer(item) || !landed.ids.has(item.id)),
    checked: landed.complete,
  };
}

/** Studio's own cap on a directive, so a capture is shown as it was approved, not shortened. */
const CAPTURE_TEXT_MAX = 2_000;

export const APPROVED_CAPTURES_NOTE =
  "A reviewer approved these taste captures, but they are not in the brand's compiled rules yet, so no other rules section shows them. They apply now, within each item's scope.";

/**
 * One page of the approved captures not compiled yet, held under the rules
 * content bound. Every item is on some page: `parts` lists the pages when
 * there is more than one. Null when `part` names no page.
 */
export function shapeUncompiledCaptures(
  found: UncompiledCaptures,
  compiled: CompiledMemories,
  part: string | null,
): Record<string, unknown> | null {
  const pages: Array<ReturnType<typeof captureRow>[]> = [[]];
  let size = 2;
  for (const row of found.items.map(captureRow)) {
    const rowSize = JSON.stringify(row).length + 1;
    if (size + rowSize > RULES_CONTENT_MAX_JSON_CHARS && pages[pages.length - 1].length > 0) {
      pages.push([]);
      size = 2;
    }
    pages[pages.length - 1].push(row);
    size += rowSize;
  }
  const index = part === null ? 0 : Number(part) - 1;
  const page = pages[index];
  if (!page) return null;
  return {
    slice_type: "rules",
    section: "approved-captures",
    available: true,
    status: "approved_not_compiled",
    note: APPROVED_CAPTURES_NOTE,
    content: page,
    rows_total: found.items.length,
    ...(pages.length > 1
      ? {
          part: String(index + 1),
          rows_omitted: found.items.length - page.length,
          parts: pages.map((rows, i) => ({ part: String(i + 1), captures: rows.length })),
        }
      : {}),
    ...(found.checked ? {} : { compiled_check: "incomplete" }),
    ...(page.some((row) => "reach" in row.scope && row.scope.reach === "template")
      ? { reach_rule: TEMPLATE_REACH_RULE }
      : {}),
    source: {
      manifest_id: cleanTasteText(compiled.manifestId, TASTE_TEXT_MAX.label),
      compiled_at: cleanTasteText(compiled.compiledAt, TASTE_TEXT_MAX.label),
    },
    untrusted_content_notice: TASTE_GUIDANCE_UNTRUSTED_NOTICE,
  };
}

function captureRow(item: TasteGuidanceItem) {
  return compactTasteItem(
    // With no review note, Studio serves the capture's own text as its reason.
    { ...item, reason: item.reason === item.directive ? null : item.reason },
    CAPTURE_TEXT_MAX,
  );
}
