import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  extractSlug,
  handleHostedRequest,
} from "../../src/hosted/router.js";
import { createMemoryRateLimitStore } from "../../src/hosted/rate-limit.js";
import type { HostedRateLimitStore } from "../../src/hosted/types.js";

const TEST_SERVICE_TOKEN = "service-token-abc";

const validator = async (token: string) => {
  if (token === "bck_test_acme_read") {
    return {
      token,
      keyId: token.slice(0, 16),
      scopes: ["read"] as const,
      allowedSlugs: ["acme"],
      environment: "staging" as const,
    };
  }
  if (token === "bck_test_pendium_full") {
    return {
      token,
      keyId: token.slice(0, 16),
      scopes: ["read", "check", "feedback"] as const,
      allowedSlugs: ["pendium"],
      environment: "staging" as const,
    };
  }
  return null;
};

const fetchBrandPackage = async (slug: string) => {
  if (slug === "acme" || slug === "pendium") {
    return {
      runtime: {
        version: "1.0.0",
        client_name: slug === "acme" ? "Acme" : "Pendium",
        compiled_at: "2026-04-19T00:00:00.000Z",
        sessions_completed: 1,
        identity: {
          colors: { primary: "#000000" },
          typography: { heading: "Inter" },
          logo: null,
        },
        visual: null,
        voice: null,
        strategy: null,
      },
    };
  }
  return null;
};

function buildRequest(url: string, init: RequestInit = {}): Request {
  return new Request(url, init);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

const baseOptions = {
  environment: "staging" as const,
  ucsBaseUrl: "https://www.brandcode.studio",
  ucsServiceToken: TEST_SERVICE_TOKEN,
  validateToken: validator,
  fetchBrandPackage,
  allowedHosts: ["mcp.example"],
};

describe("extractSlug", () => {
  it("extracts the first path segment", () => {
    expect(extractSlug("/acme")).toBe("acme");
    expect(extractSlug("/pendium/")).toBe("pendium");
    expect(extractSlug("/acme/resource")).toBe("acme");
  });
  it("rejects empty and root paths", () => {
    expect(extractSlug("/")).toBeNull();
    expect(extractSlug("")).toBeNull();
  });
  it("normalizes case to lowercase", () => {
    expect(extractSlug("/ACME")).toBe("acme");
  });
  it("rejects invalid slug characters", () => {
    expect(extractSlug("/acme_corp")).toBeNull();
    expect(extractSlug("/acme.corp")).toBeNull();
  });
});

describe("handleHostedRequest — routing + auth", () => {
  it("returns a 200 health payload at /", async () => {
    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/"),
      baseOptions,
    );
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.service).toBe("brandcode-mcp");
  });

  it("returns 404 brand_not_found on malformed slug", async () => {
    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/nope.path"),
      baseOptions,
    );
    expect(res.status).toBe(404);
    const body = await readJson(res);
    expect(body.error).toBe("brand_not_found");
  });

  it("returns 401 missing_bearer when no Authorization header", async () => {
    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", { method: "POST" }),
      baseOptions,
    );
    expect(res.status).toBe(401);
    const body = await readJson(res);
    expect(body.error).toBe("missing_bearer");
    expect(body.slug).toBe("acme");
  });

  it("returns 401 missing_bearer for malformed Authorization headers", async () => {
    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", {
        method: "POST",
        headers: { authorization: "Bearer bck_test_acme_read extra" },
      }),
      baseOptions,
    );
    expect(res.status).toBe(401);
    const body = await readJson(res);
    expect(body.error).toBe("missing_bearer");
    expect(body.slug).toBe("acme");
  });

  it("returns 401 invalid_token on unknown bearer", async () => {
    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", {
        method: "POST",
        headers: { authorization: "Bearer bck_test_unknown" },
      }),
      baseOptions,
    );
    expect(res.status).toBe(401);
    const body = await readJson(res);
    expect(body.error).toBe("invalid_token");
  });

  it("returns 403 slug_forbidden when key is valid but not authorized for slug", async () => {
    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/pendium", {
        method: "POST",
        headers: { authorization: "Bearer bck_test_acme_read" },
      }),
      baseOptions,
    );
    expect(res.status).toBe(403);
    const body = await readJson(res);
    expect(body.error).toBe("slug_forbidden");
  });
});

describe("handleHostedRequest — MCP protocol dispatch", () => {
  function initializeBody(id = 1) {
    return JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "router-test", version: "1.0.0" },
      },
    });
  }

  it("accepts an initialize call with valid bearer + slug", async () => {
    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", {
        method: "POST",
        headers: {
          authorization: "Bearer bck_test_acme_read",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: initializeBody(),
      }),
      baseOptions,
    );
    // Stateless mode: expect 200 with JSON-RPC response (enableJsonResponse: true)
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.jsonrpc).toBe("2.0");
    expect(body.result).toBeDefined();
    expect(res.headers.get("x-ratelimit-limit")).toBe("60");
    expect(res.headers.get("x-ratelimit-remaining")).toBe("59");
  });

  it("returns 429 when an authenticated key exceeds its per-brand window", async () => {
    const store = createMemoryRateLimitStore();
    const limitedOptions = {
      ...baseOptions,
      rateLimit: {
        maxRequests: 1,
        windowMs: 60_000,
        now: () => 1_800_000_000_000,
        store,
        source: "router test",
      },
    };

    const first = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", {
        method: "POST",
        headers: {
          authorization: "Bearer bck_test_acme_read",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: initializeBody(1),
      }),
      limitedOptions,
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("x-ratelimit-limit")).toBe("1");
    expect(first.headers.get("x-ratelimit-remaining")).toBe("0");

    const second = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", {
        method: "POST",
        headers: {
          authorization: "Bearer bck_test_acme_read",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: initializeBody(2),
      }),
      limitedOptions,
    );
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("60");
    const body = await readJson(second);
    expect(body.error).toBe("rate_limited");
    expect(body.rate_limits).toMatchObject({
      status: "active_pre_release_in_process",
      enforced: true,
      limit: 1,
      remaining: 0,
      window_ms: 60_000,
      reset_at: "2027-01-15T08:01:00.000Z",
      retry_after_seconds: 60,
      release_gate: "blocked",
    });
  });

  it("reports durable shared enforcement when a shared store is active", async () => {
    const seenKeys: string[] = [];
    const sharedStore: HostedRateLimitStore = {
      mode: "durable_shared",
      enforcement: "durable_shared_redis_fixed_window",
      source: "durable shared test store",
      check: async (input) => {
        seenKeys.push(input.key);
        return {
          count: 1,
          resetAt: input.now + input.windowMs,
        };
      },
    };
    const durableOptions = {
      ...baseOptions,
      rateLimit: {
        maxRequests: 10,
        windowMs: 30_000,
        now: () => 1_800_000_000_000,
        store: sharedStore,
        source: "router durable test",
      },
    };

    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", {
        method: "POST",
        headers: {
          authorization: "Bearer bck_test_acme_read",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: initializeBody(),
      }),
      durableOptions,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("x-ratelimit-limit")).toBe("10");
    expect(res.headers.get("x-ratelimit-remaining")).toBe("9");
    expect(res.headers.get("x-ratelimit-reset")).toBe("1800000030");
    // The pre-auth IP budget is per-instance memory: only the two per-key
    // budgets reach the shared store.
    expect(seenKeys).toEqual([
      "brandcode:mcp:rate-limit:staging:acme:{bck_test_acme_re}",
      "brandcode:mcp:rate-limit-global:staging:{bck_test_acme_re}",
    ]);
  });

  it("serves on per-instance limits when the durable shared store is unavailable", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const unavailableStore: HostedRateLimitStore = {
      mode: "durable_shared",
      enforcement: "durable_shared_redis_fixed_window",
      source: "durable shared test store",
      check: async () => {
        throw new Error("redis unavailable");
      },
    };
    const durableOptions = {
      ...baseOptions,
      rateLimit: {
        maxRequests: 10,
        windowMs: 30_000,
        now: () => 1_800_000_000_000,
        store: unavailableStore,
        source: "router durable test",
      },
    };

    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", {
        method: "POST",
        headers: {
          authorization: "Bearer bck_test_acme_read",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: initializeBody(),
      }),
      durableOptions,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("x-ratelimit-limit")).toBe("10");
    expect(res.headers.get("x-ratelimit-remaining")).toBe("9");
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining("durable rate-limit store failed"),
    );
    const text = await res.text();
    expect(text).not.toMatch(/redis unavailable|UPSTASH|BRANDCODE_MCP_/);
    vi.restoreAllMocks();
  });

  it("still enforces the per-key budget while the durable store is down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let storeCalls = 0;
    const unavailableStore: HostedRateLimitStore = {
      mode: "durable_shared",
      enforcement: "durable_shared_redis_fixed_window",
      source: "durable shared test store",
      check: async () => {
        storeCalls += 1;
        throw new Error("redis unavailable");
      },
    };
    const limitedOptions = {
      ...baseOptions,
      rateLimit: {
        maxRequests: 1,
        windowMs: 60_000,
        now: () => 1_800_000_000_000,
        store: unavailableStore,
        source: "router degraded test",
      },
    };
    const send = (id: number) =>
      handleHostedRequest(
        buildRequest("https://mcp.example/acme", {
          method: "POST",
          headers: {
            authorization: "Bearer bck_test_acme_read",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: initializeBody(id),
        }),
        limitedOptions,
      );

    const first = await send(1);
    expect(first.status).toBe(200);
    const callsAfterFirst = storeCalls;
    expect(callsAfterFirst).toBeGreaterThan(0);

    const second = await send(2);
    expect(second.status).toBe(429);
    const body = await readJson(second);
    expect(body).toMatchObject({
      error: "rate_limited",
      slug: "acme",
      rate_limits: {
        status: "degraded_in_process",
        enforced: true,
        enforcement: "in_process_fixed_window",
        limit: 1,
        remaining: 0,
        release_gate: "blocked",
      },
    });
    // The failed store is not retried during its cool-down.
    expect(storeCalls).toBe(callsAfterFirst);
    vi.restoreAllMocks();
  });
});


describe("handleHostedRequest — GET event stream", () => {
  function countingStore() {
    const memory = createMemoryRateLimitStore();
    const counter = { checks: 0 };
    const store: HostedRateLimitStore = {
      mode: "durable_shared",
      enforcement: "durable_shared_redis_fixed_window",
      source: "counting test store",
      check: async (input) => {
        counter.checks += 1;
        return memory.check(input);
      },
    };
    return { store, counter };
  }

  it("answers 405 before rate limiting or auth", async () => {
    const { store, counter } = countingStore();
    const validateToken = vi.fn(validator);
    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", {
        method: "GET",
        headers: {
          authorization: "Bearer bck_test_acme_read",
          accept: "text/event-stream",
        },
      }),
      { ...baseOptions, validateToken, rateLimit: { store } },
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(await readJson(res)).toMatchObject({
      error: "method_not_allowed",
      slug: "acme",
    });
    expect(counter.checks).toBe(0);
    expect(validateToken).not.toHaveBeenCalled();
  });

  it("answers 405 without a bearer too", async () => {
    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", {
        method: "GET",
        headers: { accept: "text/event-stream" },
      }),
      baseOptions,
    );
    expect(res.status).toBe(405);
  });

  it("leaves a plain GET (a probe) on the auth answer", async () => {
    const res = await handleHostedRequest(
      buildRequest("https://mcp.example/acme", { method: "GET" }),
      baseOptions,
    );
    expect(res.status).toBe(401);
  });

  it("an MCP SDK client connects, calls a tool, and does not reconnect a GET stream", async () => {
    const { store, counter } = countingStore();
    const options = { ...baseOptions, rateLimit: { store } };
    const methods: string[] = [];
    const fetchThroughRouter = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const request = new Request(input, init);
      methods.push(request.method);
      return handleHostedRequest(request, options);
    };
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import(
      "@modelcontextprotocol/sdk/client/streamableHttp.js"
    );
    const transport = new StreamableHTTPClientTransport(
      new URL("https://mcp.example/acme"),
      {
        fetch: fetchThroughRouter,
        requestInit: { headers: { authorization: "Bearer bck_test_acme_read" } },
      },
    );
    const client = new Client({ name: "get-stream-test", version: "1.0.0" });
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.length).toBeGreaterThan(0);

    // A client that got a stream back would reconnect it after 1s.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await client.close();

    const gets = methods.filter((method) => method === "GET");
    expect(gets.length).toBeLessThanOrEqual(1);
    // initialize, initialized, tools/list: 3 POSTs, 3 store checks each at most.
    expect(counter.checks).toBeLessThanOrEqual(3 * 3);
  }, 10_000);
});
