import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hostedRuntimeRouteUrl,
  postIntelligenceFindings,
  postTasteCapture,
} from "../../src/connectors/brandcode/capture.js";
import { fetchTasteGuidance } from "../../src/connectors/brandcode/taste-guidance.js";

const BASE = "https://ucs.test";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("hosted taste routes (service-token only UCS routes)", () => {
  it("builds the hosted runtime route and encodes the slug", () => {
    expect(hostedRuntimeRouteUrl(BASE, "acme", "taste-capture")).toBe(
      "https://ucs.test/api/brand/hosted/acme/runtime/taste-capture",
    );
    expect(hostedRuntimeRouteUrl(BASE, "a/b", "taste-guidance")).toBe(
      "https://ucs.test/api/brand/hosted/a%2Fb/runtime/taste-guidance",
    );
  });

  it("posts taste captures to the hosted route, never the session route", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ok: true,
        routed: "queued",
        ref: "taste-ledger:edge-capture",
        quarantined: false,
        canonicalMutation: false,
      }),
    );

    const result = await postTasteCapture(BASE, "acme", "write-token", {
      candidateRef: "variant-1",
      verdict: "distinctive",
      attributeReason: "The crop reads as ours.",
      surface: "chat",
    });

    expect(result).toMatchObject({ ok: true, routed: "queued" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(
      "https://ucs.test/api/brand/hosted/acme/runtime/taste-capture",
    );
    expect(String(url)).not.toContain("/api/brand/acme/");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init.headers).toMatchObject({ authorization: "Bearer write-token" });
  });

  it("posts intelligence findings to the hosted route", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: true, mode: "findings", count: 0, outcomes: [] }),
    );

    await postIntelligenceFindings(
      BASE,
      "acme",
      "write-token",
      { id: "recipe-1", question: "What changed?" },
      [],
    );

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(
      "https://ucs.test/api/brand/hosted/acme/runtime/intelligence-capture",
    );
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(JSON.parse(String(init.body))).toEqual({
      recipe: { id: "recipe-1", question: "What changed?" },
      findings: [],
    });
  });

  it("reads approved taste guidance from the hosted route", async () => {
    const guidance = {
      schemaVersion: "s078-tmcp1-taste-memory-guidance/v0.1",
      brandSlug: "acme",
      tasteRevision: "rev-1",
      updatedAt: null,
      guidance: [],
      counts: { approved: 0 },
      boundary: "approved only",
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, guidance }));

    const result = await fetchTasteGuidance({
      baseUrl: BASE,
      slug: "acme",
      authToken: "read-token",
    });

    expect(result).toEqual(guidance);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(
      "https://ucs.test/api/brand/hosted/acme/runtime/taste-guidance",
    );
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    expect(init.headers).toMatchObject({ authorization: "Bearer read-token" });
  });

  it("surfaces a hosted-route 404 (not a compiled brand) as a client error", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: false, error: "Not found" }, 404),
    );
    await expect(
      fetchTasteGuidance({ baseUrl: BASE, slug: "acme", authToken: "t" }),
    ).rejects.toMatchObject({ name: "BrandcodeClientError", status: 404 });
  });
});

describe("hosted taste capture refusals", () => {
  it("returns a 400 refusal body as a refusal, not a transport error", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { ok: false, code: "missing_reason", message: "Say what worked or failed." },
        400,
      ),
    );
    await expect(
      postTasteCapture(BASE, "acme", "write-token", {
        candidateRef: "variant-1",
        verdict: "generic",
        attributeReason: "meh",
        surface: "chat",
      }),
    ).resolves.toEqual({
      ok: false,
      code: "missing_reason",
      error: undefined,
      message: "Say what worked or failed.",
    });
  });

  it("still throws for a 400 that is not a refusal body, and for 401 and 500", async () => {
    for (const [body, status] of [
      ["not json", 400],
      [{ ok: false, code: "x" }, 401],
      [{ ok: false, code: "sink_failed" }, 500],
    ] as const) {
      fetchMock.mockResolvedValueOnce(
        new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
      );
      await expect(
        postTasteCapture(BASE, "acme", "write-token", {
          candidateRef: "variant-1",
          verdict: "generic",
          attributeReason: "meh",
          surface: "chat",
        }),
      ).rejects.toMatchObject({ name: "BrandcodeClientError", status });
    }
  });
});
