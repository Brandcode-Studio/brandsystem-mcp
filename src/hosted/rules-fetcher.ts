/**
 * Service-token authenticated fetcher for a hosted brand's compiled working
 * rules: UCS
 * `GET /api/brand/hosted/{slug}/rules?section=...[&id=...][&part=...][&workstream=...]`.
 *
 * Same route family, headers, and service token as the package pull
 * (brand-fetcher.ts). Read-only, one section per request. Bearer-token scope
 * is enforced before this runs; the fetcher trusts its input, but the section
 * selector is a closed list and ids/parts are pattern-checked again here so a
 * caller can never steer the upstream request outside the contract.
 *
 * section=process holds internal docs, so that request alone also says who is
 * asking (the person's key, or the signed-in person this server vouches for),
 * and Studio decides whether they may read it. Nothing here is cached: an
 * answer for one person must never reach another.
 */
import {
  PERSON_KEY_HEADER,
  VOUCHED_PERSON_HEADER,
  parseRefusal,
} from "../connectors/brandcode/capture.js";
import { studioPersonKey, studioVouchedPersonId } from "./auth.js";
import type { HostedBrandContext } from "./types.js";

const USER_AGENT = "brandcode-mcp";
const DEFAULT_TIMEOUT_MS = 15_000;
/** UCS answers are at most ~40k characters of content; anything far larger is not a rules answer. */
const MAX_BODY_CHARS = 512_000;

/** The sections Studio's rules route serves, in the order an agent should read them. */
const UPSTREAM_RULES_SECTIONS = [
  "index",
  "workstreams",
  "workstream",
  "taste-codes",
  "anti-patterns",
  "application-rules",
  "memory-index",
  "memory",
  "process",
] as const;
export type UpstreamRulesSection = (typeof UPSTREAM_RULES_SECTIONS)[number];

/**
 * Closed section selector of brand_runtime slice='rules'. approved-captures
 * is composed on this server (see approved-captures.ts), never sent upstream.
 */
export const RULES_SECTIONS = [...UPSTREAM_RULES_SECTIONS, "approved-captures"] as const;
export type RulesSection = (typeof RULES_SECTIONS)[number];

/** Workstream ids, memory ids, process doc ids, and parts. */
export const RULES_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const RULES_ID_MAX_LENGTH = 80;

/** Sections that need an `id`. `process` takes one too, but lists its docs without it. */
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
  /**
   * 404 answered by the rules route itself (a JSON body): the brand has no
   * compiled rules, or lacks this section, id, or part.
   */
  | { status: "not_found" }
  /** 400: UCS rejected the selector. */
  | { status: "rejected" }
  /** section=process only: Studio checked who is asking and said no, or could not check. */
  | { status: "refused"; code: string; message: string | null; upstreamStatus: number };

export interface FetchHostedRulesOptions {
  ucsBaseUrl: string;
  /**
   * The read-audience service token, the one the package pull sends. Studio's
   * rules route accepts only the read audience once read and write tokens are
   * split.
   */
  ucsServiceToken: string;
  slug: string;
  section: UpstreamRulesSection;
  id?: string;
  part?: string;
  /** section=process without an id: only this workstream's docs. */
  workstream?: string;
  /** The person's own key (studioPersonKey). Sent for section=process only. */
  personKey?: string;
  /** The signed-in person's id (studioVouchedPersonId). Sent for section=process only. */
  vouchedPersonId?: string;
  signal?: AbortSignal;
}

/**
 * What every rules read of this request sends: the read-audience service token
 * when the server holds split read and write tokens, else the single token.
 * Studio's rules route accepts only the read audience (or the single token
 * while no audience token is set).
 */
export function upstreamRead(
  context: HostedBrandContext,
): Pick<FetchHostedRulesOptions, "ucsBaseUrl" | "ucsServiceToken" | "slug"> {
  return {
    ucsBaseUrl: context.ucsBaseUrl,
    ucsServiceToken: context.ucsReadServiceToken || context.ucsServiceToken,
    slug: context.slug,
  };
}

/** Who is asking, for section=process. Empty when Studio cannot tell who they are. */
export function askingPerson(
  context: HostedBrandContext,
): Pick<FetchHostedRulesOptions, "personKey" | "vouchedPersonId"> {
  return {
    personKey: studioPersonKey(context.auth),
    vouchedPersonId: studioVouchedPersonId(context.auth),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function buildHostedRulesUrl(opts: FetchHostedRulesOptions): URL {
  if (!(UPSTREAM_RULES_SECTIONS as readonly string[]).includes(opts.section)) {
    throw new RulesUpstreamError(400, "invalid_section", "Unknown rules section");
  }
  for (const value of [opts.id, opts.part, opts.workstream]) {
    if (value !== undefined && !RULES_ID_PATTERN.test(value)) {
      throw new RulesUpstreamError(400, "invalid_selector", "Malformed rules id, part, or workstream");
    }
  }
  const url = new URL(
    `/api/brand/hosted/${encodeURIComponent(opts.slug)}/rules`,
    opts.ucsBaseUrl,
  );
  url.searchParams.set("section", opts.section);
  if (opts.id !== undefined) url.searchParams.set("id", opts.id);
  if (opts.part !== undefined) url.searchParams.set("part", opts.part);
  if (opts.workstream !== undefined) url.searchParams.set("workstream", opts.workstream);
  return url;
}

/** Who is asking, for the one section Studio serves by person. Never both headers. */
function personHeaders(opts: FetchHostedRulesOptions): Record<string, string> {
  if (opts.section !== "process") return {};
  if (opts.personKey) return { [PERSON_KEY_HEADER]: opts.personKey };
  if (opts.vouchedPersonId) return { [VOUCHED_PERSON_HEADER]: opts.vouchedPersonId };
  return {};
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
        ...personHeaders(opts),
      },
      // Never carry the service token or the person's key across a redirect.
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

  if (response.status === 404) {
    // The rules route answers its own 404s with a JSON error body. A 404 page
    // that is not JSON means the route itself is missing (a Studio that does
    // not serve rules yet, or a bad deploy), which is an upstream fault, not
    // a brand without rules.
    const text = await response.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = text.length <= MAX_BODY_CHARS ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (isRecord(parsed)) return { status: "not_found" };
    throw new RulesUpstreamError(
      502,
      "rules_route_unavailable",
      "UCS answered 404 without a rules answer",
      404,
    );
  }
  if (response.status === 400) return { status: "rejected" };

  if (opts.section === "process" && !response.ok) {
    // A coded refusal is about the person. Only a 401 or 403 without a code,
    // handled below, means Studio rejected this server's own credential.
    const refusal = parseRefusal(await response.text().catch(() => ""), response.status);
    if (refusal?.code) {
      return {
        status: "refused",
        code: /^[a-z0-9_]{1,64}$/.test(refusal.code) ? refusal.code : "refused",
        message: refusal.error ?? null,
        upstreamStatus: response.status,
      };
    }
  }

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
