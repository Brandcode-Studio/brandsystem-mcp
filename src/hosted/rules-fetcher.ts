/**
 * Service-token authenticated fetcher for a hosted brand's compiled working
 * rules: UCS `GET /api/brand/hosted/{slug}/rules?section=...[&id=...][&part=...]`.
 *
 * Same route family, headers, and service token as the package pull
 * (brand-fetcher.ts). Read-only, one section per request. Bearer-token scope
 * is enforced before this runs; the fetcher trusts its input, but the section
 * selector is a closed list and ids/parts are pattern-checked again here so a
 * caller can never steer the upstream request outside the contract.
 */

const USER_AGENT = "brandcode-mcp";
const DEFAULT_TIMEOUT_MS = 15_000;
/** UCS answers are at most ~40k characters of content; anything far larger is not a rules answer. */
const MAX_BODY_CHARS = 512_000;

/** Closed section selector, in the order an agent should read them. */
export const RULES_SECTIONS = [
  "index",
  "workstreams",
  "workstream",
  "taste-codes",
  "anti-patterns",
  "application-rules",
  "memory-index",
  "memory",
] as const;
export type RulesSection = (typeof RULES_SECTIONS)[number];

/** Workstream ids, memory ids, and workstream parts. */
export const RULES_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const RULES_ID_MAX_LENGTH = 80;

/** Sections that take `id`; only `workstream` also takes `part`. */
export const RULES_SECTIONS_WITH_ID: ReadonlySet<RulesSection> = new Set([
  "workstream",
  "memory",
]);

export class RulesUpstreamError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public upstreamStatus?: number,
  ) {
    super(message);
    this.name = "RulesUpstreamError";
  }
}

export type HostedRulesResult =
  | { status: "ok"; body: Record<string, unknown> }
  /** 404: the brand has no compiled rules, or lacks this section, id, or part. */
  | { status: "not_found" }
  /** 400: UCS rejected the selector. */
  | { status: "rejected" };

export interface FetchHostedRulesOptions {
  ucsBaseUrl: string;
  ucsServiceToken: string;
  slug: string;
  section: RulesSection;
  id?: string;
  part?: string;
  signal?: AbortSignal;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function buildHostedRulesUrl(opts: FetchHostedRulesOptions): URL {
  if (!(RULES_SECTIONS as readonly string[]).includes(opts.section)) {
    throw new RulesUpstreamError(400, "invalid_section", "Unknown rules section");
  }
  for (const value of [opts.id, opts.part]) {
    if (value !== undefined && !RULES_ID_PATTERN.test(value)) {
      throw new RulesUpstreamError(400, "invalid_selector", "Malformed rules id or part");
    }
  }
  const url = new URL(
    `/api/brand/hosted/${encodeURIComponent(opts.slug)}/rules`,
    opts.ucsBaseUrl,
  );
  url.searchParams.set("section", opts.section);
  if (opts.id !== undefined) url.searchParams.set("id", opts.id);
  if (opts.part !== undefined) url.searchParams.set("part", opts.part);
  return url;
}

export async function fetchHostedRules(
  opts: FetchHostedRulesOptions,
): Promise<HostedRulesResult> {
  const url = buildHostedRulesUrl(opts);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": USER_AGENT,
        authorization: `Bearer ${opts.ucsServiceToken}`,
      },
      // Never carry the service token across a redirect.
      redirect: "error",
      signal: opts.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    throw new RulesUpstreamError(
      502,
      "ucs_unreachable",
      `UCS rules fetch failed: ${(err as Error).message}`,
    );
  }

  if (response.status === 404) return { status: "not_found" };
  if (response.status === 400) return { status: "rejected" };

  if (response.status === 401 || response.status === 403) {
    throw new RulesUpstreamError(
      502,
      "ucs_auth",
      `UCS rejected service token (${response.status})`,
      response.status,
    );
  }

  if (!response.ok) {
    throw new RulesUpstreamError(
      502,
      "ucs_error",
      `UCS returned ${response.status}`,
      response.status,
    );
  }

  const text = await response.text().catch(() => "");
  if (text.length > MAX_BODY_CHARS) {
    throw new RulesUpstreamError(502, "ucs_error", "UCS rules answer is oversized");
  }
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!isRecord(body)) {
    throw new RulesUpstreamError(502, "ucs_error", "UCS rules answer is not a JSON object");
  }
  return { status: "ok", body };
}
