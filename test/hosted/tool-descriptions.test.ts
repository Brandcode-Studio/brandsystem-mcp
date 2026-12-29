/**
 * Clients pick a tool, or search for one, by its description. So the tools
 * people reach for with a question about how the work is done say that they do
 * not answer it, and which section does.
 */
import { describe, it, expect } from "vitest";
import type { HostedBrandContext } from "../../src/hosted/types.js";
import { connectHostedClient } from "./helpers.js";

const context: HostedBrandContext = {
  slug: "acme",
  auth: {
    token: "bck_test_acme",
    keyId: "bck_test_acme",
    scopes: ["read"],
    allowedSlugs: ["acme"],
    environment: "staging",
  },
  loadBrandPackage: async () => null,
  loadTasteGuidance: async () => null,
  ucsBaseUrl: "https://www.brandcode.studio",
  ucsServiceToken: "test-service-token",
};

describe("tool descriptions say where questions about the work go", () => {
  it("brand_search, brand_check, and brand_runtime name the process section; brand_status and brand_history say what they are not", async () => {
    const { client } = await connectHostedClient(context);
    const { tools } = await client.listTools();
    const description = (name: string) => tools.find((tool) => tool.name === name)!.description!;
    expect(description("brand_search")).toContain("Does not cover how the work is done");
    for (const name of ["brand_search", "brand_check", "brand_runtime"]) {
      expect(description(name), name).toContain("slice='rules' section='process'");
      expect(description(name), name).toContain("the team that runs this brand's work");
    }
    for (const name of ["brand_status", "brand_history"]) {
      expect(description(name), name).toMatch(/not the (status|history) of a batch, round, or project/);
    }
    // The first sentence is what some clients cut to.
    for (const { name, description: text } of tools) {
      expect(text!.split(/\.\s/)[0].length, name).toBeLessThanOrEqual(300);
    }
  });
});
