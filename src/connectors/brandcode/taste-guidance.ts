/**
 * Approved Taste Guidance reader for the hosted MCP:
 *   GET /api/brand/hosted/{slug}/runtime/taste-guidance
 * The UCS hosted route accepts only the hosted MCP's service token (read or
 * write audience) and answers 404 when the slug is not a compiled brand.
 */
import { hostedRuntimeRouteUrl } from "./capture.js";
import { BrandcodeClientError } from "./client.js";

const USER_AGENT = "brandcode-mcp";
const TIMEOUT_MS = 15_000;

export type TasteGuidanceItem = {
  id: string;
  directive: string;
  polarity: "use" | "avoid";
  reason: string | null;
  scope: {
    artifactKind: string | null;
    patternRef: string | null;
    surfaces: string[];
    /**
     * Reach a reviewer approved the item at, present only when set:
     * "brand" applies to all of this brand's work, "template" only within
     * `workstream` (and `template`, when named). Project-reach approvals are
     * never served as guidance.
     */
    reach?: "brand" | "template" | "project" | null;
    workstream?: string | null;
    template?: string | null;
  };
  provenance: string;
  reviewedBy: "brand-admin";
  reviewedAt: string | null;
  canonicalMutation: false;
};

export type TasteGuidanceProjection = {
  schemaVersion: "s078-tmcp1-taste-memory-guidance/v0.1";
  brandSlug: string;
  tasteRevision: string;
  updatedAt: string | null;
  guidance: TasteGuidanceItem[];
  counts: { approved: number };
  boundary: string;
};

type TasteGuidanceResponse =
  | { ok: true; guidance: TasteGuidanceProjection }
  | { ok: false; error?: string };

export async function fetchTasteGuidance(input: {
  baseUrl: string;
  slug: string;
  authToken: string;
}): Promise<TasteGuidanceProjection | null> {
  const response = await fetch(
    hostedRuntimeRouteUrl(input.baseUrl, input.slug, "taste-guidance"),
    {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": USER_AGENT,
        authorization: `Bearer ${input.authToken}`,
      },
      // Never carry the bearer token across a redirect.
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  const body = (await response
    .json()
    .catch(() => null)) as TasteGuidanceResponse | null;
  if (!response.ok || !body?.ok) {
    throw new BrandcodeClientError(
      body && "error" in body && body.error
        ? body.error
        : `Brandcode Taste Guidance API ${response.status}`,
      response.status,
      body ? JSON.stringify(body) : "",
    );
  }
  return body.guidance;
}
