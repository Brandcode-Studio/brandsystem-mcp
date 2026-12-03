import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PERSON_KEY_HEADER,
  hostedRuntimeRouteUrl,
  parseRefusal,
  postTasteCapture,
} from "../../src/connectors/brandcode/capture.js";
import { fetchTasteGuidance } from "../../src/connectors/brandcode/taste-guidance.js";
import {
  fetchTasteReviewList,
  postTasteReviewDecision,
} from "../../src/connectors/brandcode/taste-review.js";

const PERSON_KEY = `bck_test_${"Q7".repeat(16)}`;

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
    expect(hostedRuntimeRouteUrl(BASE, "acme", "taste-review")).toBe(
      "https://ucs.test/api/brand/hosted/acme/runtime/taste-review",
    );
  });

  it("sends the person key header to taste capture only when one is given", async () => {
    const ok = {
      ok: true,
      routed: "queued",
      ref: "taste-ledger:edge-capture",
      quarantined: false,
      canonicalMutation: false,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(ok)).mockResolvedValueOnce(jsonResponse(ok));
    const payload = {
      candidateRef: "variant-1",
      verdict: "distinctive" as const,
      attributeReason: "The crop reads as ours.",
      surface: "chat" as const,
    };
    await postTasteCapture(BASE, "acme", "write-token", payload, { personKey: PERSON_KEY });
    await postTasteCapture(BASE, "acme", "write-token", payload);
    expect(fetchMock.mock.calls[0][1].headers[PERSON_KEY_HEADER]).toBe(PERSON_KEY);
    expect(fetchMock.mock.calls[0][1].headers.authorization).toBe("Bearer write-token");
    expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty(PERSON_KEY_HEADER);
    expect(String(fetchMock.mock.calls[0][1].body)).not.toContain(PERSON_KEY);
  });

  it("reads the taste review list with the service token and the person key", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, items: [] }));
    await fetchTasteReviewList({
      baseUrl: BASE,
      slug: "acme",
      authToken: "read-token",
      personKey: PERSON_KEY,
      filter: "open",
      limit: 3,
      cursor: "next page",
    });
    const [url, init] = fetchMock.mock.calls[0];
    const target = new URL(String(url));
    expect(target.pathname).toBe("/api/brand/hosted/acme/runtime/taste-review");
    expect(target.searchParams.get("filter")).toBe("open");
    expect(target.searchParams.get("limit")).toBe("3");
    expect(target.searchParams.get("cursor")).toBe("next page");
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    expect(init.body).toBeUndefined();
    expect(init.headers).toMatchObject({
      authorization: "Bearer read-token",
      [PERSON_KEY_HEADER]: PERSON_KEY,
    });
    expect(init.headers).not.toHaveProperty("content-type");
  });

  it("posts one taste review decision with the service token and the person key", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, idempotent: false }));
    const payload = {
      candidateId: "hosted-taste-acme-1",
      decision: "approve" as const,
      expectedTextSha256: "e".repeat(64),
      reach: "brand" as const,
    };
    await postTasteReviewDecision({
      baseUrl: BASE,
      slug: "acme",
      authToken: "write-token",
      personKey: PERSON_KEY,
      payload,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://ucs.test/api/brand/hosted/acme/runtime/taste-review");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init.headers).toMatchObject({
      authorization: "Bearer write-token",
      "content-type": "application/json",
      [PERSON_KEY_HEADER]: PERSON_KEY,
    });
    expect(JSON.parse(String(init.body))).toEqual(payload);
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
      status: 400,
      code: "missing_reason",
      error: undefined,
      message: "Say what worked or failed.",
    });
  });

  it("returns the hourly capture cap's 429 body as a refusal", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          ok: false,
          code: "capture_rate_limited",
          message: "This brand has taken 40 taste captures in the last hour. Try again later.",
        },
        429,
      ),
    );
    await expect(
      postTasteCapture(BASE, "acme", "write-token", {
        candidateRef: "variant-1",
        verdict: "generic",
        attributeReason: "The crop reads as stock.",
        surface: "chat",
      }),
    ).resolves.toMatchObject({ ok: false, code: "capture_rate_limited" });
  });

  it("returns any non-2xx { ok: false, code } body as a refusal, the status kept", async () => {
    for (const [code, status] of [
      ["person_key_refused", 403],
      ["invalid_classification", 400],
      ["sink_failed", 500],
    ] as const) {
      fetchMock.mockResolvedValueOnce(jsonResponse({ ok: false, code, message: "No." }, status));
      await expect(
        postTasteCapture(BASE, "acme", "write-token", {
          candidateRef: "variant-1",
          verdict: "generic",
          attributeReason: "The crop reads as stock.",
          surface: "chat",
        }),
      ).resolves.toMatchObject({ ok: false, code, status, message: "No." });
    }
  });

  it("still throws for a body that is not a refusal: non-JSON, codeless 401/403/404, codeless 500", async () => {
    for (const [body, status] of [
      ["not json", 400],
      [{ error: "Unauthorized" }, 401],
      [{ ok: false }, 403],
      [{ ok: false, error: "Hosted brand not found." }, 404],
      ["<html>404</html>", 404],
      [{ ok: false, message: "boom" }, 500],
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

describe("parseRefusal", () => {
  it("reads any non-2xx { ok: false, code } as a refusal and keeps a valid current hash", () => {
    expect(
      parseRefusal(
        JSON.stringify({
          ok: false,
          code: "text_changed",
          message: "Changed.",
          currentTextSha256: "f".repeat(64),
        }),
        409,
      ),
    ).toEqual({
      ok: false,
      status: 409,
      code: "text_changed",
      error: undefined,
      message: "Changed.",
      currentTextSha256: "f".repeat(64),
    });
    expect(
      parseRefusal(JSON.stringify({ ok: false, code: "text_changed", currentTextSha256: "nope" }), 409),
    ).not.toHaveProperty("currentTextSha256");
    expect(parseRefusal(JSON.stringify({ ok: false, code: "person_key_refused" }), 403)).toMatchObject({
      code: "person_key_refused",
      status: 403,
    });
  });

  it("is not a refusal without ok:false and a code (except 400 and 429), or when not JSON", () => {
    expect(parseRefusal(JSON.stringify({ error: "Unauthorized" }), 401)).toBeNull();
    expect(parseRefusal(JSON.stringify({ ok: false }), 403)).toBeNull();
    expect(parseRefusal(JSON.stringify({ ok: false, error: "Not found" }), 404)).toBeNull();
    expect(parseRefusal("<html>404</html>", 404)).toBeNull();
    expect(parseRefusal(JSON.stringify({ ok: true, code: "x" }), 500)).toBeNull();
    expect(parseRefusal(JSON.stringify([{ ok: false, code: "x" }]), 500)).toBeNull();
    expect(parseRefusal(JSON.stringify({ ok: false, code: "" }), 500)).toBeNull();
    expect(parseRefusal(JSON.stringify({ ok: false, error: "bad" }), 400)).toMatchObject({
      ok: false,
      status: 400,
      error: "bad",
    });
  });
});
