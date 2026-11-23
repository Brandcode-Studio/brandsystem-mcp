/**
 * Inbound capture client for the Brandcode Studio runtime, used by the hosted
 * MCP. Posts edge taste judgments and research/intelligence findings to the
 * UCS hosted capture routes:
 *   POST /api/brand/hosted/{slug}/runtime/taste-capture
 *   POST /api/brand/hosted/{slug}/runtime/intelligence-capture
 *
 * These routes QUEUE candidates for human review in the brand's refinery — they
 * never promote to canon. They accept only the hosted MCP's write-audience
 * service token (no Studio session, no brand key) and answer 404 before any
 * write when the slug is not a compiled brand. Studio keeps calling the
 * session-authenticated /api/brand/{slug}/runtime/... routes itself; nothing
 * in this package calls those.
 */

import { BrandcodeClientError } from "./client.js";

const USER_AGENT = "brandsystem-mcp";
const TIMEOUT_MS = 15_000;

/** UCS hosted runtime route for one brand (service-token only). */
export function hostedRuntimeRouteUrl(
  baseUrl: string,
  slug: string,
  route: "taste-capture" | "intelligence-capture" | "taste-guidance",
): string {
  return `${baseUrl}/api/brand/hosted/${encodeURIComponent(slug)}/runtime/${route}`;
}

function parseRefusal(
  text: string,
): { ok: false; code?: string; error?: string; message?: string } | null {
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
    typeof record[key] === "string" ? (record[key] as string) : undefined;
  return {
    ok: false,
    code: pick("code"),
    error: pick("error"),
    message: pick("message"),
  };
}

async function postJson<T>(
  url: string,
  authToken: string,
  body: unknown,
): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": USER_AGENT,
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify(body),
    // Never carry the bearer token across a redirect.
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // UCS answers a refused capture (missing_reason, invalid_verdict, ...)
    // with 400 and { ok: false, code, message }. Hand that back as the
    // refusal it is, so the caller can say what to fix.
    if (res.status === 400) {
      const refusal = parseRefusal(text);
      if (refusal) return refusal as T;
    }
    throw new BrandcodeClientError(
      `Brandcode capture API ${res.status}: ${res.statusText}`,
      res.status,
      text,
    );
  }
  return (await res.json()) as T;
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
  | { ok: false; code?: string; error?: string; message?: string };

export async function postTasteCapture(
  baseUrl: string,
  slug: string,
  authToken: string,
  payload: TasteCapturePayload,
): Promise<TasteCaptureResponse> {
  return postJson<TasteCaptureResponse>(
    hostedRuntimeRouteUrl(baseUrl, slug, "taste-capture"),
    authToken,
    payload,
  );
}

// ── intelligence-capture ───────────────────────────────────────────────────────

export type ResearchCitationPayload = { url: string; title?: string };

export type ResearchFindingPayload = {
  statement: string;
  citations: ResearchCitationPayload[];
  direction?: "supports" | "gap" | "escalate";
  confidence?: number;
};

export type ResearchRecipePayload = {
  id: string;
  question: string;
  cadence?: "manual" | "weekly" | "on_signal";
  sources?: string[];
  defaultTarget?: "proof_point" | "narrative" | "escalate";
  defaultInsightType?: string;
};

export type IntelligenceCaptureOutcome =
  | { status: "queued"; statement: string; ref: string; quarantined: boolean }
  | {
      status: "escalated-to-decision";
      statement: string;
      decisionPrompt: string;
    }
  | { status: "refused"; code: string; message: string };

export type IntelligenceCaptureResponse =
  | {
      ok: true;
      mode: "findings" | "candidate";
      count: number;
      outcomes: IntelligenceCaptureOutcome[];
    }
  | { ok: false; code?: string; error?: string; message?: string };

export async function postIntelligenceFindings(
  baseUrl: string,
  slug: string,
  authToken: string,
  recipe: ResearchRecipePayload,
  findings: ResearchFindingPayload[],
): Promise<IntelligenceCaptureResponse> {
  return postJson<IntelligenceCaptureResponse>(
    hostedRuntimeRouteUrl(baseUrl, slug, "intelligence-capture"),
    authToken,
    { recipe, findings },
  );
}
