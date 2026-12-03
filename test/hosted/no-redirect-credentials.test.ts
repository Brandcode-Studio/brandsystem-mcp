/**
 * Every hosted→UCS call carries a bearer token, so none may follow a
 * redirect: a redirect to another origin would hand that origin the token.
 * These tests use real sockets (no fetch stub): origin A answers 307 to
 * origin B, and B must never see a request.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildUcsValidator } from "../../src/hosted/auth.js";
import { fetchHostedBrandPackage } from "../../src/hosted/brand-fetcher.js";
import { fetchHostedAgentHistory } from "../../src/hosted/history-fetcher.js";
import { postUcsHistoryEntry } from "../../src/hosted/ucs-history-post.js";
import { postTasteCapture } from "../../src/connectors/brandcode/capture.js";
import { fetchTasteGuidance } from "../../src/connectors/brandcode/taste-guidance.js";
import {
  fetchTasteReviewList,
  postTasteReviewDecision,
} from "../../src/connectors/brandcode/taste-review.js";

const TOKEN = "service-token-0123456789";
const KEY = `bck_test_${"b2".repeat(16)}`;

let redirector: http.Server;
let target: http.Server;
let redirectBase = "";
let targetHits: Array<{
  url: string;
  authorization: string | undefined;
  personKey?: string | string[] | undefined;
}> = [];

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

beforeAll(async () => {
  target = http.createServer((req, res) => {
    targetHits.push({
      url: req.url ?? "",
      authorization: req.headers.authorization,
      personKey: req.headers["x-brandcode-mcp-person-key"],
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, valid: false, package: null }));
  });
  const targetBase = await listen(target);
  redirector = http.createServer((req, res) => {
    req.resume();
    res.writeHead(307, { location: `${targetBase}${req.url ?? "/"}` });
    res.end();
  });
  redirectBase = await listen(redirector);
});

afterAll(async () => {
  await new Promise((resolve) => redirector.close(resolve));
  await new Promise((resolve) => target.close(resolve));
});

beforeEach(() => {
  targetHits = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("token-carrying UCS calls refuse redirects", () => {
  it("key validation", async () => {
    const validate = buildUcsValidator({
      ucsBaseUrl: redirectBase,
      ucsServiceToken: TOKEN,
      environment: "staging",
    });
    expect(await validate(KEY)).toBeNull();
    expect(targetHits).toEqual([]);
  });

  it("brand pull", async () => {
    await expect(
      fetchHostedBrandPackage({
        ucsBaseUrl: redirectBase,
        ucsServiceToken: TOKEN,
        slug: "acme",
      }),
    ).rejects.toMatchObject({ code: "ucs_unreachable" });
    expect(targetHits).toEqual([]);
  });

  it("history GET", async () => {
    await expect(
      fetchHostedAgentHistory({
        ucsBaseUrl: redirectBase,
        ucsServiceToken: TOKEN,
        slug: "acme",
        limit: 1,
      }),
    ).rejects.toMatchObject({ code: "ucs_unreachable" });
    expect(targetHits).toEqual([]);
  });

  it("history POST", async () => {
    await expect(
      postUcsHistoryEntry({
        ucsBaseUrl: redirectBase,
        ucsServiceToken: TOKEN,
        slug: "acme",
        entry: { kind: "observation" },
      }),
    ).rejects.toThrow();
    expect(targetHits).toEqual([]);
  });

  it("taste capture", async () => {
    await expect(
      postTasteCapture(redirectBase, "acme", TOKEN, {
        candidateRef: "variant-1",
        verdict: "generic",
        attributeReason: "Stock layout.",
        surface: "chat",
      }),
    ).rejects.toThrow();
    expect(targetHits).toEqual([]);
  });

  it("taste guidance", async () => {
    await expect(
      fetchTasteGuidance({ baseUrl: redirectBase, slug: "acme", authToken: TOKEN }),
    ).rejects.toThrow();
    expect(targetHits).toEqual([]);
  });

  it("taste capture with the person key", async () => {
    await expect(
      postTasteCapture(
        redirectBase,
        "acme",
        TOKEN,
        {
          candidateRef: "variant-1",
          verdict: "generic",
          attributeReason: "Stock layout.",
          surface: "chat",
        },
        { personKey: KEY },
      ),
    ).rejects.toThrow();
    expect(targetHits).toEqual([]);
  });

  it("taste review list", async () => {
    await expect(
      fetchTasteReviewList({
        baseUrl: redirectBase,
        slug: "acme",
        authToken: TOKEN,
        personKey: KEY,
      }),
    ).rejects.toThrow();
    expect(targetHits).toEqual([]);
  });

  it("taste review decision", async () => {
    await expect(
      postTasteReviewDecision({
        baseUrl: redirectBase,
        slug: "acme",
        authToken: TOKEN,
        personKey: KEY,
        payload: {
          candidateId: "hosted-taste-acme-1",
          decision: "reject",
          expectedTextSha256: "d".repeat(64),
        },
      }),
    ).rejects.toThrow();
    expect(targetHits).toEqual([]);
  });
});
