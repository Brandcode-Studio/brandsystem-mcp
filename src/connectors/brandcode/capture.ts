/**
 * Hosted runtime route client for the Brandcode Studio runtime, used by the
 * hosted MCP. Shared by taste capture (this file), taste guidance
 * (./taste-guidance.ts) and taste review (./taste-review.ts):
 *   POST /api/brand/hosted/{slug}/runtime/taste-capture
 *   GET  /api/brand/hosted/{slug}/runtime/taste-guidance
 *   GET  /api/brand/hosted/{slug}/runtime/taste-review
 *   POST /api/brand/hosted/{slug}/runtime/taste-review
 *
 * The hosted MCP writes into a brand in two places, both deliberately
 * requested and both review-only: taste capture QUEUES a candidate for human
 * review, and taste review records a named reviewer's decision on one queued
 * capture. Neither ever promotes to canon. Every route accepts only the hosted
 * MCP's service token (write audience for POSTs, read audience for GETs),
 * answers 404 before any write when the slug is not a compiled brand, and caps
 * writes per brand per hour (429). Studio keeps calling the session-
 * authenticated /api/brand/{slug}/runtime/... routes itself; nothing in this
 * package calls those.
 *
 * The person's own key is forwarded in PERSON_KEY_HEADER to taste capture,
 * taste review, and the rules route's internal process docs (rules-fetcher.ts)
 * only, so Brandcode Studio can check who is capturing, deciding, or reading. The hosted tools pass it only when Studio's key store validated
 * the key (studioPersonKey in src/hosted/auth.ts). Brandcode Studio makes
 * every authority decision; this client only carries the credentials and
 * hands refusals back.
 */

import { BrandcodeClientError } from "./client.js";

const USER_AGENT = "brandsystem-mcp";
const TIMEOUT_MS = 15_000;

/** Header that carries the person's own Brandcode MCP key to UCS. */
export const PERSON_KEY_HEADER = "x-brandcode-mcp-person-key";

/**
 * Header that carries a signed-in person's WorkOS user id to UCS when the
 * request came with a sign-in token instead of a key. The hosted server has
 * verified that token for this brand and vouches for the person with its own
 * service credential; Studio rechecks the person's role before recording
 * anything. Never sent together with PERSON_KEY_HEADER.
 */
export const VOUCHED_PERSON_HEADER = "x-brandcode-mcp-vouched-person";

export type HostedRuntimeRoute =
  | "taste-capture"
  | "taste-guidance"
  | "taste-review";

/** UCS hosted runtime route for one brand (service-token only). */
export function hostedRuntimeRouteUrl(
  baseUrl: string,
  slug: string,
  route: HostedRuntimeRoute,
): string {
  return `${baseUrl}/api/brand/hosted/${encodeURIComponent(slug)}/runtime/${route}`;
}

/** A structured refusal from a hosted runtime route, handed back to the agent. */
export type HostedRouteRefusal = {
  ok: false;
  /** HTTP status of the refusal. */
  status: number;
  code?: string;
  error?: string;
  message?: string;
  /** taste-review 409 text_changed: the hash of the item's current text. */
  currentTextSha256?: string;
};

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Read a non-2xx body as a refusal, or return null when it is not one.
 *
 * Any non-2xx whose JSON body is `{ ok: false, code: string }` is a refusal:
 * Brandcode Studio checked the request and said no, with a code the agent
 * can act on (person_key_refused, domain_not_covered, text_changed,
 * capture_rate_limited, ...). A 400 or 429 with `{ ok: false }` and no code
 * stays a refusal too, as taste capture has always treated it.
 *
 * Not a refusal, so the caller throws: a 401/403 without a code (the server's
 * own service token was rejected), a 404 without a code (no compiled brand,
 * or no such route when the body is not JSON), and any other codeless error.
 */
export function parseRefusal(
  text: string,
  status: number,
): HostedRouteRefusal | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (record.ok !== false) return null;
  const pick = (key: string) =>
    typeof record[key] === "string" && (record[key] as string).length > 0
      ? (record[key] as string)
      : undefined;
  const code = pick("code");
  if (!code && status !== 400 && status !== 429) return null;
  const current = pick("currentTextSha256");
  return {
    ok: false,
    status,
    code,
    error: pick("error"),
    message: pick("message"),
    ...(current && SHA256_HEX.test(current)
      ? { currentTextSha256: current }
      : {}),
  };
}

/**
 * One request to a hosted runtime route. Refusals come back as values (see
 * parseRefusal); every other non-2xx, and a 2xx that is not JSON, throws
 * BrandcodeClientError carrying the status and the raw body (never put into
 * a message the agent reads).
 */
export async function requestHostedRoute<T>(
  url: string,
  options: {
    method: "GET" | "POST";
    authToken: string;
    body?: unknown;
    /** The person's own key, sent in PERSON_KEY_HEADER when present. */
    personKey?: string;
    /**
     * A signed-in person's WorkOS user id, sent in VOUCHED_PERSON_HEADER when
     * present and no person key is.
     */
    vouchedPersonId?: string;
    label: string;
  },
): Promise<T | HostedRouteRefusal> {
  const res = await fetch(url, {
    method: options.method,
    headers: {
      ...(options.personKey
        ? { [PERSON_KEY_HEADER]: options.personKey }
        : options.vouchedPersonId
          ? { [VOUCHED_PERSON_HEADER]: options.vouchedPersonId }
          : {}),
      accept: "application/json",
      ...(options.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
      "user-agent": USER_AGENT,
      authorization: `Bearer ${options.authToken}`,
    },
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
    // Never carry the bearer token or the person key across a redirect.
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const refusal = parseRefusal(text, res.status);
    if (refusal) return refusal;
    throw new BrandcodeClientError(
      `Brandcode ${options.label} API ${res.status}: ${res.statusText}`,
      res.status,
      text,
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new BrandcodeClientError(
      `Brandcode ${options.label} API ${res.status}: response was not JSON`,
      res.status,
      text,
    );
  }
}

// ── taste-capture ────────────────────────────────────────────────────────────

export type TasteCapturePayload = {
  candidateRef: string;
  candidateText?: string | null;
  verdict: "distinctive" | "generic" | "flag";
  attributeReason: string;
  surface: "chat" | "code" | "studio";
  artifactKind?: string;
  proposedScope?: string[];
  runtimeVersion?: string;
  actor?: string;
  turnId?: string;
  sessionId?: string;
  /** Review domain the capture belongs to (a suggestion; Studio decides). */
  domain?: "design" | "voice";
  /** Where the judgment came from. */
  origin?: "client" | "internal";
  /** Suggested reach; a reviewer sets the binding reach on approval. */
  suggestedReach?: "brand" | "template" | "project";
  workstream?: string;
  batchId?: string;
  /** Short pointer to the source of the judgment, such as a comment thread. */
  sourceRef?: string;
};

export type TasteCaptureResponse =
  | {
      ok: true;
      routed: "queued";
      ref: string;
      quarantined: boolean;
      canonicalMutation: false;
      reviewUrl?: string;
    }
  | { ok: false; code?: string; error?: string; message?: string; status?: number };

export async function postTasteCapture(
  baseUrl: string,
  slug: string,
  authToken: string,
  payload: TasteCapturePayload,
  options: { personKey?: string; vouchedPersonId?: string } = {},
): Promise<TasteCaptureResponse> {
  return requestHostedRoute<TasteCaptureResponse>(
    hostedRuntimeRouteUrl(baseUrl, slug, "taste-capture"),
    {
      method: "POST",
      authToken,
      body: payload,
      personKey: options.personKey,
      vouchedPersonId: options.vouchedPersonId,
      label: "capture",
    },
  );
}
