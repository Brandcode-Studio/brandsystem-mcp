import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHostedFetchHandler,
  HEALTH_FUNCTION_PATH,
  publicUrl,
} from "../../src/hosted/entry.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

const BASE_ENV = {
  BRANDCODE_MCP_SERVICE_TOKEN: "svc-token",
  UCS_API_BASE_URL: "https://ucs.test",
};

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function expectGenericMisconfig(res: Response) {
  expect(res.status).toBe(503);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const text = await res.text();
  expect(JSON.parse(text)).toMatchObject({ error: "service_misconfigured" });
  // No env var names (or values) in the client-facing body.
  expect(text).not.toMatch(/BRANDCODE_MCP|VERCEL_ENV|SERVICE_TOKEN|svc-token/);
  expect(text).toMatch(/Brandcode admin/);
}

describe("hosted entry environment gate (fail closed)", () => {
  const health = () => new Request("https://mcp.staging.brandcode.studio/api/");

  it("refuses requests when BRANDCODE_MCP_ENV is unset", async () => {
    const handler = createHostedFetchHandler({ ...BASE_ENV });
    await expectGenericMisconfig(await handler(health()));
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("BRANDCODE_MCP_ENV");
  });

  it("refuses requests when BRANDCODE_MCP_ENV is not exactly production or staging", async () => {
    for (const value of ["prod", "Production", "dev", ""]) {
      const handler = createHostedFetchHandler({
        ...BASE_ENV,
        BRANDCODE_MCP_ENV: value,
      });
      await expectGenericMisconfig(await handler(health()));
    }
  });

  it("refuses a Vercel production deployment that is not declared production", async () => {
    const handler = createHostedFetchHandler({
      ...BASE_ENV,
      BRANDCODE_MCP_ENV: "staging",
      VERCEL_ENV: "production",
    });
    await expectGenericMisconfig(await handler(health()));
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("VERCEL_ENV");
  });

  it("refuses requests when the service token is missing, without naming it", async () => {
    const handler = createHostedFetchHandler({ BRANDCODE_MCP_ENV: "staging" });
    await expectGenericMisconfig(await handler(health()));
  });

  it("serves staging when explicitly configured", async () => {
    const handler = createHostedFetchHandler({
      ...BASE_ENV,
      BRANDCODE_MCP_ENV: "staging",
      VERCEL_ENV: "preview",
    });
    const res = await handler(health());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, environment: "staging" });
  });

  it("serves production when production is declared on a production deployment", async () => {
    const handler = createHostedFetchHandler({
      ...BASE_ENV,
      BRANDCODE_MCP_ENV: "production",
      VERCEL_ENV: "production",
    });
    const res = await handler(new Request("https://mcp.brandcode.studio/api/"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ environment: "production" });
  });

  it("applies BRANDCODE_MCP_ALLOWED_HOSTS to the transport host allowlist", async () => {
    const handler = createHostedFetchHandler(
      {
        ...BASE_ENV,
        BRANDCODE_MCP_ENV: "staging",
        BRANDCODE_MCP_ALLOWED_HOSTS: "preview.example",
      },
      {
        validateToken: async (token) => ({
          token,
          keyId: "k",
          scopes: ["read"],
          allowedSlugs: ["acme"],
          environment: "staging",
        }),
        rateLimit: false,
      },
    );
    const init = (host: string) =>
      new Request(`https://${host}/api/acme`, {
        method: "POST",
        headers: {
          authorization: "Bearer bck_test_whatever",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
    expect((await handler(init("preview.example"))).status).toBe(200);
    expect((await handler(init("mcp.staging.brandcode.studio"))).status).toBe(403);
  });
});

describe("hosted entry service tokens", () => {
  const ENV = {
    BRANDCODE_MCP_ENV: "staging",
    UCS_API_BASE_URL: "https://ucs.test",
  };
  const health = () => new Request("https://mcp.staging.brandcode.studio/api/");

  it("serves with only the dedicated read and write tokens", async () => {
    const handler = createHostedFetchHandler({
      ...ENV,
      BRANDCODE_MCP_READ_SERVICE_TOKEN: "read-token-0123456789",
      BRANDCODE_MCP_WRITE_SERVICE_TOKEN: "write-token-0123456789",
    });
    expect((await handler(health())).status).toBe(200);
  });

  it("refuses requests when one audience has no token and no fallback", async () => {
    const handler = createHostedFetchHandler({
      ...ENV,
      BRANDCODE_MCP_READ_SERVICE_TOKEN: "read-token-0123456789",
    });
    await expectGenericMisconfig(await handler(health()));
    const logged = String(errorSpy.mock.calls[0]?.[0]);
    expect(logged).toContain("BRANDCODE_MCP_WRITE_SERVICE_TOKEN");
    expect(logged).not.toContain("read-token-0123456789");
  });

  it("names only the audience pair in the missing-token hint", async () => {
    // Setting the legacy single token on this side alone sends one value for
    // both audiences, which Brandcode Studio's split tokens cannot both match.
    const handler = createHostedFetchHandler({ ...ENV });
    await expectGenericMisconfig(await handler(health()));
    const logged = String(errorSpy.mock.calls[0]?.[0]);
    expect(logged).toContain("set BRANDCODE_MCP_READ_SERVICE_TOKEN and BRANDCODE_MCP_WRITE_SERVICE_TOKEN");
    expect(logged).not.toContain("BRANDCODE_MCP_SERVICE_TOKEN");
  });

  it("warns once at startup when the read and write tokens are equal", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = createHostedFetchHandler({
      ...ENV,
      BRANDCODE_MCP_READ_SERVICE_TOKEN: "same-token-0123456789",
      BRANDCODE_MCP_WRITE_SERVICE_TOKEN: "same-token-0123456789",
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warning = String(warnSpy.mock.calls[0]?.[0]);
    expect(warning).toContain("same value");
    expect(warning).not.toContain("same-token-0123456789");
    expect(warning).not.toContain("BRANDCODE_MCP_SERVICE_TOKEN");
    await handler(health());
    await handler(health());
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("does not warn with only the single token", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    createHostedFetchHandler({ ...ENV, ...BASE_ENV });
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("publicUrl", () => {
  it("strips the /api rewrite prefix", () => {
    expect(publicUrl("https://mcp.example/api/acme")).toBe("https://mcp.example/acme");
    expect(publicUrl("https://mcp.example/api/")).toBe("https://mcp.example/");
    expect(publicUrl("https://mcp.example/acme")).toBe("https://mcp.example/acme");
  });

  it("maps the health function path back to the public root", () => {
    expect(publicUrl(`https://mcp.example${HEALTH_FUNCTION_PATH}`)).toBe(
      "https://mcp.example/",
    );
    expect(publicUrl("https://mcp.example/api/_health/extra")).toBe(
      "https://mcp.example/_health/extra",
    );
  });
});

describe("health check at / in production", () => {
  type Rewrite = { source: string; destination: string };
  const vercel = JSON.parse(
    readFileSync(join(repoRoot, "vercel.json"), "utf8"),
  ) as { rewrites: Rewrite[] };

  it("rewrites the public root to the health function path", () => {
    expect(vercel.rewrites).toContainEqual({
      source: "/",
      destination: HEALTH_FUNCTION_PATH,
    });
    // Brand slugs still route as before, and the health path is never a slug.
    expect(vercel.rewrites).toContainEqual({
      source: "/:slug([a-z0-9][a-z0-9-]*)",
      destination: "/api/:slug",
    });
    expect(/^[a-z0-9][a-z0-9-]*$/.test("_health")).toBe(false);
  });

  it("answers the health payload without touching Brandcode Studio or naming config", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const handler = createHostedFetchHandler({
        ...BASE_ENV,
        BRANDCODE_MCP_ENV: "production",
        VERCEL_ENV: "production",
      });
      const res = await handler(
        new Request(`https://mcp.brandcode.studio${HEALTH_FUNCTION_PATH}`),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        ok: true,
        service: "brandcode-mcp",
        environment: "production",
      });
      expect(text).not.toMatch(/token|BRANDCODE_MCP|ucs\.test|svc-token/i);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports a misconfigured deployment as a generic 503 at the root", async () => {
    const handler = createHostedFetchHandler({ BRANDCODE_MCP_ENV: "production" });
    await expectGenericMisconfig(
      await handler(new Request(`https://mcp.brandcode.studio${HEALTH_FUNCTION_PATH}`)),
    );
  });
});
