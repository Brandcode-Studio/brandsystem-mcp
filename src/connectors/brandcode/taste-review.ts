/**
 * Taste review client for the hosted MCP:
 *   GET  /api/brand/hosted/{slug}/runtime/taste-review   (read service token)
 *   POST /api/brand/hosted/{slug}/runtime/taste-review   (write service token)
 *
 * Both calls carry two credentials: the hosted MCP's service token as the
 * bearer, and the person's own Brandcode MCP key in PERSON_KEY_HEADER.
 * Brandcode Studio checks the person key itself on every call (this brand,
 * this deployment, review scope, a named person on the brand's reviewer
 * list) and makes every authority decision: which items a person may decide,
 * self-approval, the text-hash precondition, rate limits. This client carries
 * the request and hands structured refusals back; it never decides anything.
 *
 * Every response field is typed here for the caller's convenience only. The
 * hosted tool treats each value as untrusted and cleans or fences it.
 */
import {
  hostedRuntimeRouteUrl,
  requestHostedRoute,
  type HostedRouteRefusal,
} from "./capture.js";

export type TasteReviewFilter = "decidable" | "open" | "client" | "approved";
export type TasteReviewDecision = "approve" | "defer" | "reject";
export type TasteReach = "brand" | "template" | "project";

export type TasteReviewListItem = {
  candidateId: string;
  status: string;
  deferUntil: string | null;
  capturedAt: string | null;
  verdict: string | null;
  artifactKind: string | null;
  surfaces: string[];
  domain: { value: string; source: string } | null;
  origin: string | null;
  suggestion: {
    reach: string | null;
    workstream: string | null;
    batchId: string | null;
    sourceRef: string | null;
  } | null;
  capturedBy: { label: string | null; verified: boolean } | null;
  selfCapture: boolean;
  text: string | null;
  truncated: boolean;
  textSha256: string | null;
  quarantined: boolean;
  lastDecision: {
    decision: string;
    byLabel: string | null;
    at: string | null;
    reach: string | null;
    workstream: string | null;
    batchId: string | null;
    note: string | null;
  } | null;
  can: { approve: boolean; defer: boolean; reject: boolean };
  blocked: Record<string, string>;
};

export type TasteReviewListResponse = {
  ok: true;
  brand: string;
  reviewer: {
    label: string;
    role: string;
    domains: string[];
    selfApprove: string;
  };
  items: TasteReviewListItem[];
  totalOpen: number;
  nextCursor: string | null;
  tasteRevision: string | null;
  reviewUrl: string | null;
};

export type TasteReviewDecisionPayload = {
  candidateId: string;
  decision: TasteReviewDecision;
  expectedTextSha256: string;
  reach?: TasteReach;
  workstream?: string;
  template?: string;
  batchId?: string;
  brandcodeUniversal?: boolean;
  deferDays?: number;
  note?: string;
};

export type TasteReviewDecisionResponse = {
  ok: true;
  idempotent: boolean;
  candidateId: string;
  decision: TasteReviewDecision;
  status: string;
  priorStatus: string | null;
  /** role is null when Brandcode Studio has no reviewer role to report. */
  decidedBy: { label: string; role: string | null } | null;
  /**
   * true: the reviewer approved their own capture. false: any other decision,
   * or an approval of someone else's capture. null: an approval whose
   * capturer Brandcode Studio cannot identify (capturer unknown).
   */
  selfApproved: boolean | null;
  reach: TasteReach | null;
  workstream: string | null;
  template: string | null;
  batchId: string | null;
  brandcodeUniversal: boolean;
  /** not-served: the item is not approved (deferred or rejected). */
  guidance: "served" | "not-served" | "not-served-project-reach" | null;
  deferUntil: string | null;
  returnsToQueueAt: string | null;
  tasteRevision: string | null;
  reviewUrl: string | null;
  canonicalMutation: false;
};

export async function fetchTasteReviewList(input: {
  baseUrl: string;
  slug: string;
  /** Read-audience service token. */
  authToken: string;
  /** The person's own key; omitted when Brandcode Studio cannot resolve it. */
  personKey?: string;
  /** A signed-in person's WorkOS user id, when there is no key. */
  vouchedPersonId?: string;
  filter?: TasteReviewFilter;
  limit?: number;
  cursor?: string;
}): Promise<TasteReviewListResponse | HostedRouteRefusal> {
  const url = new URL(
    hostedRuntimeRouteUrl(input.baseUrl, input.slug, "taste-review"),
  );
  if (input.filter) url.searchParams.set("filter", input.filter);
  if (input.limit !== undefined) url.searchParams.set("limit", String(input.limit));
  if (input.cursor) url.searchParams.set("cursor", input.cursor);
  return requestHostedRoute<TasteReviewListResponse>(url.toString(), {
    method: "GET",
    authToken: input.authToken,
    personKey: input.personKey,
    vouchedPersonId: input.vouchedPersonId,
    label: "taste review",
  });
}

export async function postTasteReviewDecision(input: {
  baseUrl: string;
  slug: string;
  /** Write-audience service token. */
  authToken: string;
  /** The person's own key; omitted when Brandcode Studio cannot resolve it. */
  personKey?: string;
  /** A signed-in person's WorkOS user id, when there is no key. */
  vouchedPersonId?: string;
  payload: TasteReviewDecisionPayload;
}): Promise<TasteReviewDecisionResponse | HostedRouteRefusal> {
  return requestHostedRoute<TasteReviewDecisionResponse>(
    hostedRuntimeRouteUrl(input.baseUrl, input.slug, "taste-review"),
    {
      method: "POST",
      authToken: input.authToken,
      personKey: input.personKey,
      vouchedPersonId: input.vouchedPersonId,
      body: input.payload,
      label: "taste review",
    },
  );
}
