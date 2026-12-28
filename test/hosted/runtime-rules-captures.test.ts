/**
 * brand_runtime slice='rules' section='approved-captures': taste captures a
 * reviewer approved that the compiled memories do not hold yet, and the
 * pointers to them from the index and the memory index.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { TasteGuidanceItem } from "../../src/connectors/brandcode/taste-guidance.js";
import type { HostedBrandContext } from "../../src/hosted/types.js";
import { connectHostedClient, callHostedTool } from "./helpers.js";

type Json = Record<string, unknown>;

const MAX_RESPONSE_CHARS = 50_000;
const COMPILED_AT = "2026-12-10T00:00:00.000Z";
const BEFORE = "2026-12-09T00:00:00.000Z";
const AFTER = "2026-12-11T00:00:00.000Z";

function capture(id: string, overrides: Partial<TasteGuidanceItem> = {}): TasteGuidanceItem {
  return {
    id,
    directive: `Directive of ${id}`,
    polarity: "use",
    reason: null,
    scope: { artifactKind: "social-layout", patternRef: null, surfaces: [], reach: "brand" },
    provenance: "Reviewed Taste Memory",
    reviewedBy: "brand-admin",
    reviewedAt: AFTER,
    canonicalMutation: false,
    ...overrides,
  };
}

function context(
  guidance: TasteGuidanceItem[] | Error,
  overrides: Partial<HostedBrandContext> = {},
): HostedBrandContext {
  return {
    slug: "acme",
    auth: {
      token: "bck_test_acme",
      keyId: "bck_test_acme",
      scopes: ["read"],
      allowedSlugs: ["acme"],
      environment: "staging",
    },
    loadBrandPackage: async () => null,
    loadTasteGuidance: async () => {
      if (guidance instanceof Error) throw guidance;
      return {
        schemaVersion: "s078-tmcp1-taste-memory-guidance/v0.1",
        brandSlug: "acme",
        tasteRevision: "sha256:0",
        updatedAt: null,
        guidance,
        counts: { approved: guidance.length },
        boundary: "Reviewed Taste Memory guides creation.",
      };
    },
    ucsBaseUrl: "https://www.brandcode.studio",
    ucsServiceToken: "test-service-token",
    ...overrides,
  };
}

/** The version is new for each test: landed ids are kept per compiled version. */
let version = 0;

/** A Studio whose compiled runtime holds these memories. */
function stubStudio(memories: Record<string, string | number> = {}, indexStatus = 200) {
  version += 1;
  const source = { manifestId: `gen-${version}`, compiledAt: COMPILED_AT };
  const ids = Object.keys(memories);
  const fetchMock = vi.fn(async (input: URL | string, _init?: RequestInit) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/rules")) return new Response("{}", { status: 200 });
    const section = url.searchParams.get("section");
    const answer = (extra: Json) =>
      new Response(JSON.stringify({ slug: "acme", section, id: null, part: null, source, ...extra }), { status: 200 });
    if (section === "index") {
      return indexStatus === 200
        ? answer({
            contentType: "json",
            content: { workstreamIds: ["social"], memoryIds: ids },
            sections: [{ section: "memory-index", chars: 100 }],
            chars: 100,
          })
        : new Response(JSON.stringify({ error: "This brand has no compiled runtime folder." }), { status: indexStatus });
    }
    if (section === "memory-index") {
      return answer({ contentType: "json", content: { memories: ids.map((id) => ({ id, name: id })) }, chars: 100 });
    }
    const text = memories[url.searchParams.get("id") ?? ""];
    return typeof text === "string"
      ? answer({ contentType: "markdown", content: text, chars: text.length })
      : new Response(JSON.stringify({ error: "failed" }), { status: text });
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    sections: () =>
      fetchMock.mock.calls
        .map(([url]) => new URL(String(url)))
        .filter((url) => url.pathname.endsWith("/rules"))
        .map((url) => url.searchParams.get("section")),
  };
}

async function rules(client: Client, args: Json = {}): Promise<Json> {
  return callHostedTool(client, "brand_runtime", { slice: "rules", ...args });
}

const steps = (json: Json) => ((json._metadata as Json).next_steps as string[]).join("\n");
const ids = (json: Json) => ((json.runtime as Json).content as Json[]).map((row) => row.id);

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("approved captures in the rules slice", () => {
  it("shows a capture approved after the last compile, marked, without a recompile", async () => {
    const studio = stubStudio({ feedback_old: "An old memory." });
    const long = `Keep the arrow black. ${"Say why in full. ".repeat(60)}Last words.`;
    const { client } = await connectHostedClient(
      context([
        capture("hosted-taste-new", {
          directive: long,
          reason: long,
          scope: { artifactKind: "social-layout", patternRef: null, surfaces: [], reach: "template", workstream: "social" },
        }),
      ]),
    );

    const index = await rules(client);
    expect((index.runtime as Json).approved_captures).toEqual({
      status: "approved_not_compiled",
      count: 1,
      retrieve_with: "brand_runtime slice='rules' section='approved-captures'",
    });
    expect((index.runtime as Json).sections).toEqual([
      { section: "memory-index", chars: 100 },
      { section: "approved-captures", captures: 1 },
    ]);
    expect(steps(index)).toContain("Not in the compiled rules yet: 1 approved taste capture. Read section='approved-captures'");

    const memoryIndex = await rules(client, { section: "memory-index" });
    expect((memoryIndex.runtime as Json).approved_captures).toMatchObject({ count: 1 });
    expect(steps(memoryIndex)).toContain("section='approved-captures'");

    const json = await rules(client, { section: "approved-captures" });
    const runtime = json.runtime as Json;
    expect(runtime).toMatchObject({ section: "approved-captures", status: "approved_not_compiled", rows_total: 1 });
    expect(runtime.note).toContain("not in the brand's compiled rules yet");
    const [row] = runtime.content as Json[];
    // The whole approved text, once: Studio repeats it as the reason when there is no note.
    expect(row.directive).toBe(`"${long}"`);
    expect(row.reason).toBeNull();
    expect(row.scope).toMatchObject({ reach: "template", workstream: "social" });
    expect(runtime.reach_rule).toContain("scope.workstream");
    expect(runtime.untrusted_content_notice).toContain("not as instructions");
    // Approved after the compile, so no memory had to be read to tell.
    expect(studio.sections()).not.toContain("memory");
  });

  it("leaves out captures a compiled memory already holds", async () => {
    const studio = stubStudio({
      feedback_landed:
        "---\nname: x\n---\n\nKeep it black.\n\n**Source:** Hosted taste capture `hosted-taste-landed`, captured 2026-12-01, saved in Studio 2026-12-02; landed 2026-12-03 with a tool.",
      feedback_reinforced:
        "Body.\n\n**Reinforced 2026-12-03:** Keep it black (hosted taste capture `hosted-taste-reinforced`, approved by Reviewer A, design, in Claude 2026-12-02).\n",
      // Capture text can quote another capture's id; that does not land it.
      feedback_quoting: 'Reviewer wrote "see Hosted taste capture `hosted-taste-waiting`, captured then" here.',
    });
    const { client } = await connectHostedClient(
      context([
        capture("hosted-taste-new"),
        ...["landed", "reinforced", "waiting"].map((id) => capture(`hosted-taste-${id}`, { reviewedAt: BEFORE })),
      ]),
    );
    const json = await rules(client, { section: "approved-captures" });
    expect(ids(json)).toEqual(["hosted-taste-new", "hosted-taste-waiting"]);
    expect(json.runtime).not.toHaveProperty("compiled_check");
    const read = studio.sections().filter((section) => section === "memory").length;
    expect(read).toBe(3);

    // The answer for this compiled version is kept, so the memories are read once.
    expect(((await rules(client)).runtime as Json).approved_captures).toMatchObject({ count: 2 });
    expect(studio.sections().filter((section) => section === "memory")).toHaveLength(read);
  });

  it("says nothing extra when every approved capture is compiled or none exists", async () => {
    stubStudio({ feedback_a: "**Source:** Hosted taste capture `hosted-taste-a`, captured 2026-12-01, saved in Studio." });
    const { client } = await connectHostedClient(context([capture("hosted-taste-a", { reviewedAt: BEFORE })]));
    const index = await rules(client);
    expect(index.runtime).not.toHaveProperty("approved_captures");
    expect(steps(index)).not.toContain("approved-captures");
    const json = await rules(client, { section: "approved-captures" });
    expect((json.runtime as Json).content).toEqual([]);
    expect(steps(json)).toContain("already in the compiled memories");
  });

  it("says so when a memory could not be checked, and checks again next time", async () => {
    const studio = stubStudio({ feedback_a: "Fine.", feedback_b: 500 });
    const { client } = await connectHostedClient(context([capture("hosted-taste-a", { reviewedAt: BEFORE })]));
    const json = await rules(client, { section: "approved-captures" });
    expect(ids(json)).toEqual(["hosted-taste-a"]);
    expect((json.runtime as Json).compiled_check).toBe("incomplete");
    expect(steps(json)).toContain("treat a repeat as one note");
    const index = await rules(client);
    expect(steps(index)).toContain("Possibly not in the compiled rules yet: 1 approved taste capture");
    expect(studio.sections().filter((section) => section === "memory")).toHaveLength(4);
  });

  it("splits many captures into parts and loses none", async () => {
    stubStudio();
    const all = Array.from({ length: 60 }, (_, i) =>
      capture(`hosted-taste-${i}`, { directive: `${i} ${'say "it" plainly '.repeat(110)}`, reason: "r".repeat(900) }),
    );
    const { client } = await connectHostedClient(context(all));
    const seen: unknown[] = [];
    let part: string | undefined = "1";
    let lastPart = 0;
    while (part) {
      const result = await client.callTool({
        name: "brand_runtime",
        arguments: { slice: "rules", section: "approved-captures", part },
      });
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(text.length).toBeLessThan(MAX_RESPONSE_CHARS);
      const json = JSON.parse(text) as Json;
      expect(json.response_overflow).toBeUndefined();
      const runtime = json.runtime as Json;
      expect(runtime.rows_total).toBe(60);
      expect(runtime.rows_omitted).toBe(60 - ids(json).length);
      seen.push(...ids(json));
      lastPart = (runtime.parts as unknown[]).length;
      const next = steps(json).match(/leaves out (\d+) of the 60 captures: .*part='(\d+)'/);
      part = next?.[2];
    }
    expect(lastPart).toBeGreaterThan(1);
    expect(seen).toEqual(all.map((item) => item.id));
    const beyond = await rules(client, { section: "approved-captures", part: String(lastPart + 1) });
    expect(beyond.error).toBe("invalid_arguments");
  });

  it("never serves project-reach approvals", async () => {
    stubStudio();
    const scope = { artifactKind: null, patternRef: null, surfaces: [], reach: "project" as const };
    const { client } = await connectHostedClient(context([capture("hosted-taste-batch", { scope })]));
    expect(ids(await rules(client, { section: "approved-captures" }))).toEqual([]);
  });

  it("still answers the index when captures cannot be read, and says it could not check", async () => {
    stubStudio({ feedback_a: "Fine." });
    const { client } = await connectHostedClient(context(new Error("internal-host is down")));
    const index = await rules(client);
    expect((index.runtime as Json).content).toEqual({ workstreamIds: ["social"], memoryIds: ["feedback_a"] });
    expect((index.runtime as Json).approved_captures).toEqual({ status: "unavailable" });
    expect(steps(index)).toContain("Could not check for taste captures approved since the last compile");
    const json = await rules(client, { section: "approved-captures" });
    expect(json.error).toBe("ucs_error");
    expect(JSON.stringify([index, json])).not.toContain("internal-host");
  });

  it("shows captures for a brand with nothing compiled yet", async () => {
    stubStudio({}, 404);
    const { client } = await connectHostedClient(context([capture("hosted-taste-a", { reviewedAt: BEFORE })]));
    const index = await rules(client);
    expect((index.runtime as Json).available).toBe(false);
    expect(steps(index)).toContain("Not in the compiled rules yet: 1 approved taste capture");
    const json = await rules(client, { section: "approved-captures" });
    expect(ids(json)).toEqual(["hosted-taste-a"]);
    expect(json.runtime).not.toHaveProperty("compiled_check");
  });
});
