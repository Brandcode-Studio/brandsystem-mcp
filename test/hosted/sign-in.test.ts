/**
 * Sign-in (OAuth) for the hosted Brandcode MCP — first slice of
 * specs/brandcode-mcp-connector-oauth-spec.md.
 *
 * Tokens are signed here with a local RSA key and checked against a local
 * key set, so no network is involved. Studio is a stubbed fetch.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWTVerifyGetKey,
} from "jose";
import { handleHostedRequest } from "../../src/hosted/router.js";
import { publicUrl } from "../../src/hosted/entry.js";
import { readSignInOptions } from "../../src/hosted/env.js";
import {
  BrandRoleCache,
  lookupBrandRole,
  resetDefaultBrandRoleCache,
  scopesForRole,
  verifySignInToken,
} from "../../src/hosted/sign-in.js";
import {
  authorizeRequest,
  AuthError,
  resetDefaultKeyValidationCache,
  studioPersonKey,
  studioVouchedPersonId,
} from "../../src/hosted/auth.js";
import { UpstreamError } from "../../src/hosted/brand-fetcher.js";
import {
  PERSON_KEY_HEADER,
  postTasteCapture,
  VOUCHED_PERSON_HEADER,
} from "../../src/connectors/brandcode/capture.js";
import { createHostedServer } from "../../src/hosted/server.js";
import type {
  BrandRole,
  HostedBrandContext,
  SignInOptions,
} from "../../src/hosted/types.js";
import { connectHostedClient } from "./helpers.js";

const ISSUER = "https://auth.example.test";
const ORIGIN = "https://mcp.example";
const READ_TOKEN = "read-service-token";
const WRITE_TOKEN = "write-service-token";
const USER = "user_01JABCDEF0123456789";

let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;
let jwks: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" };
  jwks = createLocalJWKSet({ keys: [publicJwk] });
  otherPrivateKey = (await generateKeyPair("RS256")).privateKey;
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetDefaultBrandRoleCache();
  resetDefaultKeyValidationCache();
});

async function signToken(
  overrides: {
    sub?: string;
    aud?: string;
    iss?: string;
    expiresIn?: string;
    key?: CryptoKey;
    extra?: Record<string, unknown>;
  } = {},
): Promise<string> {
  return new SignJWT({ client_id: "client_claude", ...(overrides.extra ?? {}) })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setSubject(overrides.sub ?? USER)
    .setIssuer(overrides.iss ?? ISSUER)
    .setAudience(overrides.aud ?? `${ORIGIN}/cyera`)
    .setIssuedAt()
    .setExpirationTime(overrides.expiresIn ?? "5m")
    .sign(overrides.key ?? privateKey);
}

function signInOptions(
  roles: Record<string, BrandRole | null> = { [USER]: "editor" },
  extra: Partial<SignInOptions> = {},
): SignInOptions & { lookupBrandRole: ReturnType<typeof vi.fn> } {
  const lookup = vi.fn(async ({ userId }: { userId: string }) => roles[userId] ?? null);
  return {
    issuer: ISSUER,
    publicOrigin: ORIGIN,
    brands: ["cyera"],
    jwks,
    lookupBrandRole: lookup,
    roleCache: new BrandRoleCache(),
    ...extra,
  } as SignInOptions & { lookupBrandRole: ReturnType<typeof vi.fn> };
}

function routerOptions(signIn: SignInOptions) {
  return {
    environment: "production" as const,
    ucsBaseUrl: "https://studio.example",
    ucsServiceToken: WRITE_TOKEN,
    ucsReadServiceToken: READ_TOKEN,
    ucsWriteServiceToken: WRITE_TOKEN,
    allowedHosts: ["mcp.example"],
    rateLimit: false as const,
    signIn,
    fetchBrandPackage: async () => ({
      runtime: {
        version: "1.0.0",
        client_name: "Cyera",
        compiled_at: "2026-12-01T00:00:00.000Z",
        sessions_completed: 1,
        identity: { colors: {}, typography: {}, logo: null },
        visual: null,
        voice: null,
        strategy: null,
      },
    }),
    fetchTasteGuidance: async () => null,
  };
}

function headersWith(token?: string): Headers {
  return new Headers(token ? { authorization: `Bearer ${token}` } : {});
}

const initializeBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  },
});

function mcpPost(path: string, token: string | null, body = initializeBody): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body,
  });
}

const AUDIENCE_TOKENS = {
  BRANDCODE_MCP_READ_SERVICE_TOKEN: "read-token",
  BRANDCODE_MCP_WRITE_SERVICE_TOKEN: "write-token",
};

describe("sign-in settings from the environment", () => {
  it("is off when nothing is set", () => {
    expect(readSignInOptions({}, "production")).toEqual({ options: null, error: null });
  });

  it("defaults the public origin in production", () => {
    const result = readSignInOptions(
      {
        ...AUDIENCE_TOKENS,
        BRANDCODE_MCP_SIGN_IN_ISSUER: "https://auth.brandcode.example/",
        BRANDCODE_MCP_SIGN_IN_BRANDS: "cyera, cyera",
      },
      "production",
    );
    expect(result).toEqual({
      options: {
        issuer: "https://auth.brandcode.example",
        publicOrigin: "https://mcp.brandcode.studio",
        brands: ["cyera"],
      },
      error: null,
    });
  });

  it("turns sign-in off, with a logged reason, when anything is invalid", () => {
    for (const env of [
      { BRANDCODE_MCP_SIGN_IN_ISSUER: "http://auth.example", BRANDCODE_MCP_SIGN_IN_BRANDS: "cyera" },
      { BRANDCODE_MCP_SIGN_IN_ISSUER: "https://auth.example?x=1", BRANDCODE_MCP_SIGN_IN_BRANDS: "cyera" },
      { BRANDCODE_MCP_SIGN_IN_ISSUER: "https://auth.example" },
      { BRANDCODE_MCP_SIGN_IN_ISSUER: "https://auth.example", BRANDCODE_MCP_SIGN_IN_BRANDS: "Cyera_X" },
      { BRANDCODE_MCP_SIGN_IN_BRANDS: "cyera" },
    ]) {
      const result = readSignInOptions({ ...AUDIENCE_TOKENS, ...env }, "production");
      expect(result.options).toBeNull();
      expect(result.error).toBeTruthy();
    }
    // Outside production, the production origin would accept production tokens.
    expect(
      readSignInOptions(
        {
          ...AUDIENCE_TOKENS,
          BRANDCODE_MCP_SIGN_IN_ISSUER: "https://auth.example",
          BRANDCODE_MCP_SIGN_IN_BRANDS: "cyera",
          BRANDCODE_MCP_PUBLIC_ORIGIN: "https://mcp.brandcode.studio",
        },
        "staging",
      ).options,
    ).toBeNull();
    // Staging has no default public origin.
    const staging = readSignInOptions(
      {
        ...AUDIENCE_TOKENS,
        BRANDCODE_MCP_SIGN_IN_ISSUER: "https://auth.example",
        BRANDCODE_MCP_SIGN_IN_BRANDS: "cyera",
      },
      "staging",
    );
    expect(staging.options).toBeNull();
  });

  it("stays off with only the legacy single service token", () => {
    const result = readSignInOptions(
      {
        BRANDCODE_MCP_SERVICE_TOKEN: "legacy-token",
        BRANDCODE_MCP_SIGN_IN_ISSUER: "https://auth.example",
        BRANDCODE_MCP_SIGN_IN_BRANDS: "cyera",
      },
      "production",
    );
    expect(result.options).toBeNull();
    expect(result.error).toContain("legacy single token");
  });
});

describe("discovery", () => {
  it("maps the rewritten function path back to the well-known path", () => {
    expect(publicUrl(`${ORIGIN}/api/_prm?brand=cyera`)).toBe(
      `${ORIGIN}/.well-known/oauth-protected-resource/cyera`,
    );
    expect(publicUrl(`${ORIGIN}/api/_prm?brand=..%2Fx`)).toBe(`${ORIGIN}/_prm?brand=..%2Fx`);
  });

  it("serves the protected resource document for a brand with sign-in on", async () => {
    const res = await handleHostedRequest(
      new Request(`${ORIGIN}/.well-known/oauth-protected-resource/cyera`),
      routerOptions(signInOptions()),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: `${ORIGIN}/cyera`,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
      resource_name: "Brandcode",
    });
  });

  it("keeps serving the document while the shared rate-limit store is down", async () => {
    let storeCalls = 0;
    const res = await handleHostedRequest(
      new Request(`${ORIGIN}/.well-known/oauth-protected-resource/acme`),
      {
        ...routerOptions(signInOptions(undefined, { brands: ["acme"] })),
        rateLimit: {
          store: {
            mode: "durable_shared",
            enforcement: "durable_shared_redis_fixed_window",
            source: "durable shared test store",
            check: async () => {
              storeCalls += 1;
              throw new Error("ERR max requests limit exceeded");
            },
          },
        },
      },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { resource: string }).resource).toBe(`${ORIGIN}/acme`);
    // Discovery is pre-auth: only the per-instance IP budget applies.
    expect(storeCalls).toBe(0);
  });

  it("answers 404 for any other brand or path", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource/acme",
      "/.well-known/oauth-protected-resource/",
      "/.well-known/oauth-protected-resource/cyera/extra",
    ]) {
      const res = await handleHostedRequest(
        new Request(`${ORIGIN}${path}`),
        routerOptions(signInOptions()),
      );
      expect(res.status).toBe(404);
    }
  });

  it("points a 401 at the document on a brand with sign-in on", async () => {
    const res = await handleHostedRequest(mcpPost("/cyera", null), routerOptions(signInOptions()));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/cyera"`,
    );
  });

  it("marks a bad token invalid in the 401 challenge", async () => {
    const res = await handleHostedRequest(
      mcpPost("/cyera", await signToken({ key: otherPrivateKey })),
      routerOptions(signInOptions()),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("never sends a Brandcode key user to sign in", async () => {
    const res = await handleHostedRequest(
      mcpPost("/cyera", "bck_live_not_a_real_key"),
      routerOptions(signInOptions()),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("adds no challenge on a brand without sign-in", async () => {
    const res = await handleHostedRequest(mcpPost("/acme", null), routerOptions(signInOptions()));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBeNull();
  });
});

describe("checking a sign-in token", () => {
  it("accepts a valid token and maps the role onto permissions", async () => {
    const signIn = signInOptions();
    const info = await authorizeRequest(headersWith(await signToken()), "cyera", routerOptions(signIn));
    expect(info).toMatchObject({
      token: "",
      keyId: `person:${USER}`,
      scopes: ["read", "check", "feedback", "capture", "review"],
      allowedSlugs: ["cyera"],
      environment: "production",
      keySource: "sign_in",
      person: { userId: USER, clientId: "client_claude", role: "editor" },
    });
    expect(signIn.lookupBrandRole).toHaveBeenCalledWith({
      ucsBaseUrl: "https://studio.example",
      readServiceToken: READ_TOKEN,
      slug: "cyera",
      userId: USER,
    });
  });

  it("gives members and viewers everything but review", () => {
    expect(scopesForRole("member")).toEqual(["read", "check", "feedback", "capture"]);
    expect(scopesForRole("viewer")).toEqual(["read", "check", "feedback", "capture"]);
    for (const role of ["owner", "admin", "editor", "reviewer"] as const) {
      expect(scopesForRole(role)).toContain("review");
    }
  });

  it.each([
    ["another brand's audience", { aud: `${ORIGIN}/acme` }],
    ["the bare origin as audience", { aud: ORIGIN }],
    ["a wrong issuer", { iss: "https://evil.example" }],
    ["an expired token", { expiresIn: "-10m" }],
    ["a token signed by another key", { key: undefined as unknown as CryptoKey, other: true }],
    ["a subject that is not a WorkOS user", { sub: "client_01ABC" }],
    ["an agent identity", { extra: { sub_profile: "ai_agent" } }],
  ])("refuses %s with 401 invalid_token", async (_label, overrides) => {
    const signIn = signInOptions();
    const { other, ...rest } = overrides as Record<string, unknown>;
    const token = await signToken({
      ...(rest as Parameters<typeof signToken>[0]),
      ...(other ? { key: otherPrivateKey } : {}),
    });
    const err = await authorizeRequest(headersWith(token), "cyera", routerOptions(signIn)).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(AuthError);
    expect((err as AuthError).status).toBe(401);
    expect((err as AuthError).code).toBe("invalid_token");
    expect(signIn.lookupBrandRole).not.toHaveBeenCalled();
  });

  it("refuses an unsigned or HS256 token", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({ sub: USER, iss: ISSUER, aud: `${ORIGIN}/cyera`, exp: 9e9, iat: 1 }),
    ).toString("base64url");
    const hs = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(USER)
      .setIssuer(ISSUER)
      .setAudience(`${ORIGIN}/cyera`)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode("a-shared-secret-of-sufficient-length"));
    for (const token of [`${header}.${body}.sig`, hs]) {
      await expect(
        authorizeRequest(headersWith(token), "cyera", routerOptions(signInOptions())),
      ).rejects.toMatchObject({ status: 401, code: "invalid_token" });
    }
  });

  it("refuses a valid person with no role on the brand with a final 403", async () => {
    const res = await handleHostedRequest(
      mcpPost("/cyera", await signToken()),
      routerOptions(signInOptions({ [USER]: null })),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("not_a_member");
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("cuts off a removed member once the 30-second role answer expires", async () => {
    let now = 1_000_000;
    const roles: Record<string, BrandRole | null> = { [USER]: "member" };
    const signIn = signInOptions(roles, {
      roleCache: new BrandRoleCache({ now: () => now }),
    });
    const token = await signToken();
    await expect(
      authorizeRequest(headersWith(token), "cyera", routerOptions(signIn)),
    ).resolves.toMatchObject({ keySource: "sign_in" });

    roles[USER] = null; // removed from the brand in Studio
    now += 29_000;
    await expect(
      authorizeRequest(headersWith(token), "cyera", routerOptions(signIn)),
    ).resolves.toMatchObject({ keySource: "sign_in" });
    now += 2_000;
    await expect(
      authorizeRequest(headersWith(token), "cyera", routerOptions(signIn)),
    ).rejects.toMatchObject({ status: 403, code: "not_a_member" });
  });

  it("does not treat an unreachable key set as a bad token", async () => {
    const failing: JWTVerifyGetKey = async () => {
      throw new TypeError("fetch failed");
    };
    const res = await handleHostedRequest(
      mcpPost("/cyera", await signToken()),
      routerOptions(signInOptions(undefined, { jwks: failing })),
    );
    expect(res.status).toBe(502);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("sign_in_unavailable");
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("answers 502, not 401, for a key id the key set does not hold yet", async () => {
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "rotated-key" })
      .setSubject(USER)
      .setIssuer(ISSUER)
      .setAudience(`${ORIGIN}/cyera`)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(otherPrivateKey);
    const res = await handleHostedRequest(mcpPost("/cyera", token), routerOptions(signInOptions()));
    expect(res.status).toBe(502);
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("never checks a sign-in token on a brand without sign-in", async () => {
    const signIn = signInOptions();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      authorizeRequest(headersWith(await signToken({ aud: `${ORIGIN}/acme` })), "acme", routerOptions(signIn)),
    ).rejects.toMatchObject({ status: 401, code: "invalid_token" });
    expect(signIn.lookupBrandRole).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("verifySignInToken rejects oversized bearers without parsing", async () => {
    expect(await verifySignInToken(`${"a".repeat(9000)}.b.c`, "cyera", signInOptions())).toBeNull();
  });
});

describe("Brandcode keys keep working beside sign-in", () => {
  it("checks a key on a sign-in brand exactly as before", async () => {
    const key = `bck_live_${"a1".repeat(16)}`;
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            valid: true,
            keyId: "key_cyera_julien",
            environment: "production",
            scopes: ["read", "capture"],
            allowedSlugs: ["cyera"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const signIn = signInOptions();
    const info = await authorizeRequest(headersWith(key), "cyera", routerOptions(signIn));
    expect(info).toMatchObject({ keyId: "key_cyera_julien", keySource: "ucs", token: key });
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://studio.example/api/brandcode-mcp/keys/validate",
    );
    expect(signIn.lookupBrandRole).not.toHaveBeenCalled();
  });
});

describe("asking Studio for a role", () => {
  function stub(status: number, body: unknown) {
    const fetchMock = vi.fn(
      async () =>
        new Response(typeof body === "string" ? body : JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const input = {
    ucsBaseUrl: "https://studio.example",
    readServiceToken: READ_TOKEN,
    slug: "cyera",
    userId: USER,
  };

  it("posts the person and brand with the read credential and refuses redirects", async () => {
    const fetchMock = stub(200, { member: true, role: "reviewer" });
    expect(await lookupBrandRole(input)).toBe("reviewer");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://studio.example/api/brandcode-mcp/people/brand-role");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${READ_TOKEN}`);
    expect(JSON.parse(String(init.body))).toEqual({ slug: "cyera", workosUserId: USER });
  });

  it("reads a non-member as no role", async () => {
    stub(200, { member: false });
    expect(await lookupBrandRole(input)).toBeNull();
  });

  it.each([
    [401, { error: "nope" }, "ucs_auth"],
    [500, { error: "boom" }, "ucs_error"],
    [200, { member: true, role: "superuser" }, "ucs_error"],
    [200, "not json", "ucs_error"],
  ])("treats status %s / %j as Studio failing (%s)", async (status, body, code) => {
    stub(status as number, body);
    const err = await lookupBrandRole(input).catch((e) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).code).toBe(code);
  });
});

describe("the sign-in token is never passed on", () => {
  it("vouches for the person instead of forwarding a key", async () => {
    const info = await authorizeRequest(
      headersWith(await signToken()),
      "cyera",
      routerOptions(signInOptions()),
    );
    expect(studioPersonKey(info)).toBeUndefined();
    expect(studioVouchedPersonId(info)).toBe(USER);
  });

  it("sends the vouched header only when there is no person key", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await postTasteCapture("https://studio.example", "cyera", WRITE_TOKEN, {} as never, {
      vouchedPersonId: USER,
    });
    await postTasteCapture("https://studio.example", "cyera", WRITE_TOKEN, {} as never, {
      personKey: "bck_live_key",
      vouchedPersonId: USER,
    });
    const first = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    const second = fetchMock.mock.calls[1][1].headers as Record<string, string>;
    expect(first[VOUCHED_PERSON_HEADER]).toBe(USER);
    expect(first[PERSON_KEY_HEADER]).toBeUndefined();
    expect(second[PERSON_KEY_HEADER]).toBe("bck_live_key");
    expect(second[VOUCHED_PERSON_HEADER]).toBeUndefined();
  });

  it("keeps the token out of every request a capture makes", async () => {
    const token = await signToken();
    const seen: string[] = [];
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      seen.push(JSON.stringify({ url: String(url), headers: init?.headers, body: init?.body }));
      return new Response(
        JSON.stringify({ ok: true, routed: "queued", ref: "r1", quarantined: false, canonicalMutation: false }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const capture = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "capture_taste",
        arguments: {
          candidate_ref: "post-1",
          verdict: "distinctive",
          attribute_reason: "The crop reads as ours.",
          candidate_text: "Hero with caption",
          surface: "studio",
          artifact_kind: "social-layout",
        },
      },
    });
    const res = await handleHostedRequest(
      mcpPost("/cyera", token, capture),
      routerOptions(signInOptions()),
    );
    expect(res.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seen.length).toBeGreaterThan(0);
    const captureCall = seen.find((s) => s.includes("taste-capture"));
    expect(captureCall).toBeDefined();
    expect(captureCall).toContain(VOUCHED_PERSON_HEADER);
    expect(captureCall).toContain(`Bearer ${WRITE_TOKEN}`);
    for (const call of seen) {
      expect(call).not.toContain(token);
      expect(call).not.toContain(token.split(".")[2]);
    }
    // The audit record names the person, their role and their client.
    const audit = seen.find((s) => s.includes("mcp_hosted_capture_taste"));
    expect(audit).toContain(`person:${USER}`);
    expect(audit).toContain('\\"personRole\\":\\"editor\\"');
    expect(audit).toContain("client_claude");
  });
});

describe("Studio refusing a signed-in person", () => {
  async function captureWith(status: number, body: Record<string, unknown>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })),
    );
    const capture = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "capture_taste",
        arguments: {
          candidate_ref: "post-1",
          verdict: "distinctive",
          attribute_reason: "The crop reads as ours.",
          candidate_text: "Hero with caption",
          surface: "studio",
          artifact_kind: "social-layout",
        },
      },
    });
    const res = await handleHostedRequest(
      mcpPost("/cyera", await signToken(), capture),
      routerOptions(signInOptions()),
    );
    const rpc = (await res.json()) as { result: { content: Array<{ text: string }> } };
    const json = JSON.parse(rpc.result.content[0].text) as Record<string, unknown> & {
      _metadata: { next_steps: string[] };
    };
    return { ...json, next_steps: json._metadata.next_steps };
  }

  it("points a refused signed-in capturer at their brand membership, not a key", async () => {
    const json = await captureWith(403, { ok: false, code: "person_key_refused" });
    expect(json.error).toBe("person_key_refused");
    expect(json.next_steps[0]).toContain("membership");
    expect(json.next_steps[0]).not.toContain("key");
  });

  it("asks for a retry when Studio cannot check the capturer", async () => {
    const json = await captureWith(503, { ok: false, code: "capture_unavailable" });
    expect(json).toMatchObject({ error: "capture_unavailable", upstream_status: 503 });
    expect(json.next_steps[0]).toBe("Retry in a moment. The capture was not recorded.");
  });
});

describe("read-only marks", () => {
  it("marks only the read tools read-only", async () => {
    const context = {
      slug: "cyera",
      auth: {
        token: "",
        keyId: "k",
        scopes: ["read"],
        allowedSlugs: ["cyera"],
        environment: "production",
      },
      loadBrandPackage: async () => null,
      loadTasteGuidance: async () => null,
      ucsBaseUrl: "https://studio.example",
      ucsServiceToken: WRITE_TOKEN,
    } as HostedBrandContext;
    const { client } = await connectHostedClient(context);
    const { tools } = await client.listTools();
    const readOnly = Object.fromEntries(
      tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint === true]),
    );
    expect(readOnly).toEqual({
      brand_runtime: true,
      brand_search: true,
      brand_check: true,
      brand_status: true,
      list_brand_assets: true,
      get_brand_asset: true,
      brand_feedback: false,
      capture_taste: false,
      brand_history: true,
      review_taste: false,
    });
    expect(createHostedServer).toBeTypeOf("function");
  });
});
