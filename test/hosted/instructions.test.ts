/**
 * What the hosted server tells a client when it connects. Without it the
 * assistant knows only the connector's name, and people never name a tool or
 * a section.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { handleHostedRequest } from "../../src/hosted/router.js";
import { hostedInstructions } from "../../src/hosted/server.js";
import type { BrandcodeMcpAuthInfo, HostedBrandContext } from "../../src/hosted/types.js";
import { connectHostedClient } from "./helpers.js";

function context(auth: Partial<BrandcodeMcpAuthInfo> = {}, slug = "acme"): HostedBrandContext {
  return {
    slug,
    auth: {
      token: "bck_test_acme",
      keyId: "bck_test_acme",
      scopes: ["read", "check", "feedback", "capture"],
      allowedSlugs: [slug],
      environment: "staging",
      ...auth,
    },
    loadBrandPackage: async () => {
      throw new Error("the instructions must not wait for the package");
    },
    loadTasteGuidance: async () => null,
    ucsBaseUrl: "https://www.brandcode.studio",
    ucsServiceToken: "test-service-token",
  };
}

const ACME =
  "This is the source of truth for the acme brand: its rules, and how its work is done. " +
  "Use it first, before searching chat, drives, or wikis, for any question about acme's voice, design, copy rounds, layouts, or how its batches are run. " +
  "Start with brand_runtime slice='rules': section='index' for the rules, then section='process' for how the work is done (not where a job stands today). " +
  "Process docs are only for the team that runs the brand's work. If they are refused, tell the person so plainly, then answer from the rules if they cover it: do not guess or keep looking for them. " +
  "Use brand_search for facts and proof points. " +
  "When the person corrects the work, offer to record it with capture_taste.";

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("hosted server instructions", () => {
  it("reach a connecting client, naming the brand it is for", async () => {
    const { client } = await connectHostedClient(context());
    expect(client.getInstructions()).toBe(ACME);
    const other = await connectHostedClient(context({}, "northwind"));
    expect(other.client.getInstructions()).toContain("northwind's voice");
    expect(other.client.getInstructions()).not.toContain("acme");
  });

  it("survive the hosted transport, with no call to Brandcode Studio", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { auth } = context();
    const response = await handleHostedRequest(
      new Request("https://mcp.example/acme", {
        method: "POST",
        headers: {
          authorization: `Bearer ${auth.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          host: "mcp.example",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "instructions-test", version: "1.0.0" },
          },
        }),
      }),
      {
        environment: "staging",
        ucsServiceToken: "test-service-token",
        validateToken: async () => auth,
        allowedHosts: ["mcp.example"],
      },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { instructions?: string } };
    expect(body.result.instructions).toBe(ACME);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("say the same to everyone on the brand, and offer capture only where it works", () => {
    const signedIn = context({
      keySource: "sign_in",
      person: { userId: "user_01EXAMPLE", clientId: null, role: "viewer" },
    });
    expect(hostedInstructions(signedIn)).toBe(ACME);
    const readOnly = hostedInstructions(context({ scopes: ["read"] }));
    expect(readOnly).not.toContain("capture_taste");
    expect(ACME.startsWith(readOnly)).toBe(true);
  });

  it("stay short, with the lead to the process docs in the part every client keeps", () => {
    expect(ACME.split(/\s+/).length).toBeLessThanOrEqual(125);
    const opening = ACME.slice(0, 512);
    expect(opening).toContain("before searching chat, drives, or wikis");
    expect(opening).toContain("section='process' for how the work is done");
    expect(opening).toContain("tell the person so plainly");
  });
});
