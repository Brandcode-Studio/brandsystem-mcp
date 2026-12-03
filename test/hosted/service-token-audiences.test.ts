/**
 * Hosted→UCS service tokens per audience: reads (key validation, brand pull,
 * taste guidance, taste review list, history GET) carry the read token;
 * writes (taste capture, taste review decisions, history POST from telemetry
 * and feedback) carry the write token. With only the single token configured,
 * every call carries that token, as before. The person's own key travels in
 * its own header to taste capture and taste review only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyValidationCache } from "../../src/hosted/auth.js";
import { createHostedFetchHandler } from "../../src/hosted/entry.js";
import { fetchHostedAgentHistory } from "../../src/hosted/history-fetcher.js";
import { handleHostedRequest, type RouterOptions } from "../../src/hosted/router.js";

const KEY = `bck_test_${"a1".repeat(16)}`;

type Recorded = {
  url: string;
  method: string;
  bearer: string | null;
  personKey: string | null;
  body: string;
};

const PERSON_KEY_HEADER = "x-brandcode-mcp-person-key";
const TEXT_HASH = "c".repeat(64);

let calls: Recorded[];
const originalTestKeys = process.env.BRANDCODE_MCP_TEST_KEYS;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeUcs(url: string, method: string): Response {
  const path = new URL(url).pathname;
  if (path === "/api/brandcode-mcp/keys/validate") {
    return json({
      valid: true,
      keyId: "bck_test_key1",
      environment: "staging",
      scopes: ["read", "capture", "feedback", "review"],
      allowedSlugs: ["acme"],
    });
  }
  if (path === "/api/brand/hosted/acme/pull") {
    return json({
      package: {
        runtime: {
          version: "1.0.0",
          client_name: "Acme",
          compiled_at: "2026-04-19T00:00:00.000Z",
          sessions_completed: 1,
          identity: {
            colors: { primary: "#000000" },
            typography: { heading: "Inter" },
            logo: null,
          },
          visual: null,
          voice: { tone: "Calm." },
          strategy: null,
        },
      },
    });
  }
  if (path === "/api/brand/hosted/acme/runtime/taste-guidance") {
    return json({
      ok: true,
      guidance: {
        schemaVersion: "s078-tmcp1-taste-memory-guidance/v0.1",
        brandSlug: "acme",
        tasteRevision: "rev-1",
        updatedAt: null,
        guidance: [],
        counts: { approved: 0 },
        boundary: "approved only",
      },
    });
  }
  if (path === "/api/brand/hosted/acme/runtime/taste-capture" && method === "POST") {
    return json({
      ok: true,
      routed: "queued",
      ref: "taste-ledger:edge-capture",
      quarantined: false,
      canonicalMutation: false,
    });
  }
  if (path === "/api/brand/hosted/acme/runtime/taste-review" && method === "GET") {
    return json({
      ok: true,
      brand: "acme",
      reviewer: { label: "Reviewer One", role: "design", domains: ["design"], selfApprove: "always" },
      items: [],
      totalOpen: 0,
      nextCursor: null,
      tasteRevision: "rev-1",
      reviewUrl: null,
    });
  }
  if (path === "/api/brand/hosted/acme/runtime/taste-review" && method === "POST") {
    return json({
      ok: true,
      idempotent: false,
      candidateId: "hosted-taste-acme-1",
      decision: "reject",
      status: "rejected",
      priorStatus: "pending",
      decidedBy: { label: "Reviewer One", role: "design" },
      selfApproved: false,
      reach: null,
      workstream: null,
      template: null,
      batchId: null,
      brandcodeUniversal: false,
      guidance: null,
      deferUntil: null,
      returnsToQueueAt: "2027-01-01T00:00:00.000Z",
      tasteRevision: "rev-2",
      reviewUrl: null,
      canonicalMutation: false,
    });
  }
  if (path === "/api/brand/hosted/acme/agent/history") {
    return json({ ok: true, history: [] });
  }
  return json({ error: "unexpected" }, 500);
}

beforeEach(() => {
  delete process.env.BRANDCODE_MCP_TEST_KEYS;
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = init.method ?? "GET";
      const headers = (init.headers ?? {}) as Record<string, string>;
      const auth = headers.authorization ?? null;
      calls.push({
        url,
        method,
        bearer: auth ? auth.replace(/^Bearer /, "") : null,
        personKey: headers[PERSON_KEY_HEADER] ?? null,
        body: typeof init.body === "string" ? init.body : "",
      });
      return fakeUcs(url, method);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalTestKeys === undefined) delete process.env.BRANDCODE_MCP_TEST_KEYS;
  else process.env.BRANDCODE_MCP_TEST_KEYS = originalTestKeys;
});

type Invoke = (request: Request) => Promise<Response>;

function viaRouter(options: RouterOptions): Invoke {
  return (request) => handleHostedRequest(request, options);
}

async function rpc(
  invoke: Invoke,
  method: string,
  params: Record<string, unknown>,
  url = "https://mcp.example/acme",
): Promise<Record<string, unknown>> {
  const res = await invoke(
    new Request(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  expect(res.status).toBe(200);
  // Telemetry POSTs are fire-and-forget; let them dispatch.
  await new Promise((resolve) => setTimeout(resolve, 10));
  return ((await res.json()) as { result: Record<string, unknown> }).result;
}

async function callToolVia(
  invoke: Invoke,
  name: string,
  args: Record<string, unknown>,
  url?: string,
): Promise<Record<string, unknown>> {
  const result = (await rpc(invoke, "tools/call", { name, arguments: args }, url)) as {
    content: Array<{ text: string }>;
  };
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

function callTool(
  options: RouterOptions,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return callToolVia(viaRouter(options), name, args);
}

/** Every slice brand_runtime advertises, so a new slice is covered here. */
async function runtimeSlices(invoke: Invoke, url?: string): Promise<string[]> {
  const result = (await rpc(invoke, "tools/list", {}, url)) as {
    tools: Array<{
      name: string;
      inputSchema: { properties: { slice?: { enum?: string[] } } };
    }>;
  };
  const runtime = result.tools.find((tool) => tool.name === "brand_runtime");
  const slices = runtime?.inputSchema.properties.slice?.enum ?? [];
  expect(slices).toContain("full");
  return slices;
}

/**
 * Run every hosted tool that reaches Brandcode Studio on its own (each
 * brand_runtime slice, brand_history, brand_feedback, capture_taste,
 * review_taste list and decision). Returns every tool answer the agent saw.
 */
async function exerciseEveryUcsCall(invoke: Invoke, url?: string) {
  const answers: Array<Record<string, unknown>> = [];
  for (const slice of await runtimeSlices(invoke, url)) {
    answers.push(await callToolVia(invoke, "brand_runtime", { slice }, url));
  }
  answers.push(await callToolVia(invoke, "brand_history", { limit: 5 }, url));
  answers.push(
    await callToolVia(
      invoke,
      "brand_feedback",
      { kind: "observation", summary: "The voice slice read clearly." },
      url,
    ),
  );
  const captured = await callToolVia(
    invoke,
    "capture_taste",
    {
      candidate_ref: "variant-1",
      verdict: "distinctive",
      attribute_reason: "The crop and caption read as ours.",
    },
    url,
  );
  expect(captured).toMatchObject({ captured: true, routed: "queued" });
  answers.push(captured);
  const listed = await callToolVia(invoke, "review_taste", { action: "list" }, url);
  expect(listed).toMatchObject({ action: "list", items: [] });
  answers.push(listed);
  const decided = await callToolVia(
    invoke,
    "review_taste",
    {
      action: "reject",
      candidate_id: "hosted-taste-acme-1",
      expected_text_sha256: TEXT_HASH,
    },
    url,
  );
  expect(decided).toMatchObject({ decision: "reject", status: "rejected" });
  answers.push(decided);
  return answers;
}

/** The person key reaches only taste capture and taste review, never output. */
function expectPersonKeyOnlyWhereNeeded(answers: Array<Record<string, unknown>>) {
  for (const call of calls) {
    const path = new URL(call.url).pathname;
    const carries =
      path.endsWith("/runtime/taste-capture") ||
      path.endsWith("/runtime/taste-review");
    expect(call.personKey, `${call.method} ${path}`).toBe(carries ? KEY : null);
    // Never in a URL, and in no body but key validation's own: telemetry,
    // history, capture, and review bodies included.
    expect(call.url).not.toContain(KEY);
    if (path !== "/api/brandcode-mcp/keys/validate") {
      expect(call.body, `${call.method} ${path}`).not.toContain(KEY);
    }
  }
  for (const answer of answers) {
    expect(JSON.stringify(answer)).not.toContain(KEY);
  }
}

function isWriteCall(call: Recorded): boolean {
  const path = new URL(call.url).pathname;
  return (
    call.method === "POST" &&
    (path.endsWith("/runtime/taste-capture") ||
      path.endsWith("/runtime/taste-review") ||
      path.endsWith("/agent/history"))
  );
}

/** Each call carries its audience's token, and every kind of call happened. */
function expectAudiences(read: string, write: string) {
  for (const call of calls) {
    const path = new URL(call.url).pathname;
    expect(call.bearer, `${call.method} ${path}`).toBe(
      isWriteCall(call) ? write : read,
    );
  }
  const seen = new Set(
    calls.map((call) => `${call.method} ${new URL(call.url).pathname}`),
  );
  for (const expected of [
    "POST /api/brandcode-mcp/keys/validate",
    "GET /api/brand/hosted/acme/pull",
    "GET /api/brand/hosted/acme/runtime/taste-guidance",
    "GET /api/brand/hosted/acme/agent/history",
    "POST /api/brand/hosted/acme/agent/history",
    "POST /api/brand/hosted/acme/runtime/taste-capture",
    "GET /api/brand/hosted/acme/runtime/taste-review",
    "POST /api/brand/hosted/acme/runtime/taste-review",
  ]) {
    expect(seen, expected).toContain(expected);
  }
}

function baseOptions(tokens: Partial<RouterOptions>): RouterOptions {
  return {
    environment: "staging",
    ucsBaseUrl: "https://ucs.test",
    ucsServiceToken: "legacy-token-0123456789",
    allowedHosts: ["mcp.example"],
    rateLimit: false,
    validationCache: new KeyValidationCache(),
    ...tokens,
  };
}

function bearerFor(path: string, method: string): string[] {
  return calls
    .filter((call) => new URL(call.url).pathname === path && call.method === method)
    .map((call) => call.bearer ?? "");
}

describe("hosted service-token audiences", () => {
  const split = {
    ucsReadServiceToken: "read-token-0123456789",
    ucsWriteServiceToken: "write-token-0123456789",
  };

  it("sends the read token on validation, pull and taste guidance", async () => {
    const runtime = await callTool(baseOptions(split), "brand_runtime", {
      slice: "full",
    });
    expect(runtime.taste_guidance_status).toBe("empty");

    expect(bearerFor("/api/brandcode-mcp/keys/validate", "POST")).toEqual([
      split.ucsReadServiceToken,
    ]);
    expect(bearerFor("/api/brand/hosted/acme/pull", "GET")).toEqual([
      split.ucsReadServiceToken,
    ]);
    expect(
      bearerFor("/api/brand/hosted/acme/runtime/taste-guidance", "GET"),
    ).toEqual([split.ucsReadServiceToken]);
    // The telemetry record for the call is a history POST: a write.
    expect(bearerFor("/api/brand/hosted/acme/agent/history", "POST")).toEqual([
      split.ucsWriteServiceToken,
    ]);
  });

  it("sends the write token only on taste capture and history POST", async () => {
    const captured = await callTool(baseOptions(split), "capture_taste", {
      candidate_ref: "variant-1",
      verdict: "distinctive",
      attribute_reason: "The crop and caption read as ours.",
    });
    expect(captured).toMatchObject({ captured: true, routed: "queued" });

    expect(
      bearerFor("/api/brand/hosted/acme/runtime/taste-capture", "POST"),
    ).toEqual([split.ucsWriteServiceToken]);
    for (const call of calls) {
      const path = new URL(call.url).pathname;
      expect(call.bearer, `${call.method} ${path}`).toBe(
        isWriteCall(call) ? split.ucsWriteServiceToken : split.ucsReadServiceToken,
      );
    }
  });

  it("sends the read token on every read across the tools, brand_history included", async () => {
    await exerciseEveryUcsCall(viaRouter(baseOptions(split)));
    expect(bearerFor("/api/brand/hosted/acme/agent/history", "GET")).toEqual([
      split.ucsReadServiceToken,
    ]);
    expectAudiences(split.ucsReadServiceToken, split.ucsWriteServiceToken);
  });

  it("lists taste reviews with the read token and decides with the write token", async () => {
    await callTool(baseOptions(split), "review_taste", { action: "list" });
    await callTool(baseOptions(split), "review_taste", {
      action: "reject",
      candidate_id: "hosted-taste-acme-1",
      expected_text_sha256: TEXT_HASH,
    });
    expect(bearerFor("/api/brand/hosted/acme/runtime/taste-review", "GET")).toEqual([
      split.ucsReadServiceToken,
    ]);
    expect(bearerFor("/api/brand/hosted/acme/runtime/taste-review", "POST")).toEqual([
      split.ucsWriteServiceToken,
    ]);
  });

  it("sends the person key only to taste capture and taste review, never in output or telemetry", async () => {
    const answers = await exerciseEveryUcsCall(viaRouter(baseOptions(split)));
    expect(
      calls.filter((call) => call.personKey !== null).map((call) => `${call.method} ${new URL(call.url).pathname}`),
    ).toEqual([
      "POST /api/brand/hosted/acme/runtime/taste-capture",
      "GET /api/brand/hosted/acme/runtime/taste-review",
      "POST /api/brand/hosted/acme/runtime/taste-review",
    ]);
    expectPersonKeyOnlyWhereNeeded(answers);
  });

  it("sends no person key for an env-seeded staging key, even a well-formed one", async () => {
    // Studio has never seen an env-seeded key: forwarding it would only make
    // Studio refuse a capture it would otherwise record as unverified.
    process.env.BRANDCODE_MCP_TEST_KEYS = `${KEY}:acme:read,check,feedback,capture,review`;
    const answers = await exerciseEveryUcsCall(viaRouter(baseOptions(split)));
    const paths = calls.map((call) => `${call.method} ${new URL(call.url).pathname}`);
    expect(paths).not.toContain("POST /api/brandcode-mcp/keys/validate");
    expect(paths).toContain("POST /api/brand/hosted/acme/runtime/taste-capture");
    expect(paths).toContain("GET /api/brand/hosted/acme/runtime/taste-review");
    expect(calls.filter((call) => call.personKey !== null)).toEqual([]);
    for (const call of calls) expect(call.body).not.toContain(KEY);
    for (const answer of answers) expect(JSON.stringify(answer)).not.toContain(KEY);
  });

  it("sends the single token everywhere when no dedicated tokens are set", async () => {
    await callTool(baseOptions({}), "brand_runtime", { slice: "full" });
    await callTool(baseOptions({}), "capture_taste", {
      candidate_ref: "variant-2",
      verdict: "generic",
      attribute_reason: "The layout is a stock template.",
    });
    expect(calls.length).toBeGreaterThanOrEqual(6);
    expect(new Set(calls.map((call) => call.bearer))).toEqual(
      new Set(["legacy-token-0123456789"]),
    );
  });
});

describe("service tokens through the deployment entry", () => {
  const ENTRY_URL = "https://mcp.staging.brandcode.studio/api/acme";
  const READ = "read-token-0123456789";
  const WRITE = "write-token-0123456789";
  const LEGACY = "legacy-token-0123456789";

  function entry(env: Record<string, string>): Invoke {
    return createHostedFetchHandler(
      {
        BRANDCODE_MCP_ENV: "staging",
        UCS_API_BASE_URL: "https://ucs.test",
        ...env,
      },
      { rateLimit: false, validationCache: new KeyValidationCache() },
    );
  }

  it("maps BRANDCODE_MCP_READ/WRITE_SERVICE_TOKEN to the read and write calls", async () => {
    await exerciseEveryUcsCall(
      entry({
        BRANDCODE_MCP_READ_SERVICE_TOKEN: READ,
        BRANDCODE_MCP_WRITE_SERVICE_TOKEN: WRITE,
      }),
      ENTRY_URL,
    );
    expect(calls.every((call) => call.url.startsWith("https://ucs.test/"))).toBe(true);
    expectAudiences(READ, WRITE);
  });

  it("fills a missing dedicated token from BRANDCODE_MCP_SERVICE_TOKEN", async () => {
    await exerciseEveryUcsCall(
      entry({
        BRANDCODE_MCP_SERVICE_TOKEN: LEGACY,
        BRANDCODE_MCP_WRITE_SERVICE_TOKEN: WRITE,
      }),
      ENTRY_URL,
    );
    expectAudiences(LEGACY, WRITE);
  });

  it("sends the single token everywhere when only it is set", async () => {
    await exerciseEveryUcsCall(
      entry({ BRANDCODE_MCP_SERVICE_TOKEN: LEGACY }),
      ENTRY_URL,
    );
    expectAudiences(LEGACY, LEGACY);
  });
});

describe("fetchHostedAgentHistory token choice", () => {
  it("prefers the read-audience token for the history GET", async () => {
    await fetchHostedAgentHistory({
      ucsBaseUrl: "https://ucs.test",
      ucsServiceToken: "write-token-0123456789",
      ucsReadServiceToken: "read-token-0123456789",
      slug: "acme",
      limit: 1,
    });
    expect(calls[0]).toMatchObject({
      method: "GET",
      bearer: "read-token-0123456789",
    });
  });

  it("falls back to the single token when no read token is given", async () => {
    await fetchHostedAgentHistory({
      ucsBaseUrl: "https://ucs.test",
      ucsServiceToken: "legacy-token-0123456789",
      slug: "acme",
      limit: 1,
    });
    expect(calls[0].bearer).toBe("legacy-token-0123456789");
  });
});

describe("upstream rejection of the server's own credential", () => {
  function rejectingUcs(rejectPath: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        const url = String(input);
        const method = init.method ?? "GET";
        if (new URL(url).pathname === rejectPath) {
          return json({ error: "Service-token auth required." }, 401);
        }
        return fakeUcs(url, method);
      }),
    );
  }

  it("answers 502 ucs_auth, not 401 invalid_token, when key validation is refused", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    rejectingUcs("/api/brandcode-mcp/keys/validate");
    const res = await handleHostedRequest(
      new Request("https://mcp.example/acme", {
        method: "POST",
        headers: {
          authorization: `Bearer ${KEY}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
      baseOptions({}),
    );
    expect(res.status).toBe(502);
    expect(res.headers.get("www-authenticate")).toBeNull();
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body).toMatchObject({ error: "ucs_auth", slug: "acme" });
    expect(String(body.message)).toContain("Your key was not checked");
    expect(text).not.toContain("invalid_token");
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("legacy-token-0123456789");
    expect(errorSpy).toHaveBeenCalled();
  });

  it("tells capture_taste callers the server credential failed, not their key", async () => {
    rejectingUcs("/api/brand/hosted/acme/runtime/taste-capture");
    const json = await callTool(baseOptions({}), "capture_taste", {
      candidate_ref: "variant-3",
      verdict: "flag",
      attribute_reason: "Needs a human eye on the crop.",
    });
    expect(json).toMatchObject({
      error: "ucs_auth",
      status: 502,
      upstream_status: 401,
      canonical_mutation: false,
    });
    const what = String(
      (json._metadata as Record<string, unknown> | undefined)?.what_happened ??
        json.what_happened,
    );
    expect(what).toContain("this server's own credentials");
    expect(what).toContain("not recorded");
  });
});
