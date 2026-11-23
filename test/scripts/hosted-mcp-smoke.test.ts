import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHttpServer } from "../../src/index-http.js";
import type { RouterOptions } from "../../src/hosted/router.js";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scriptPath = join(repoRoot, "scripts", "hosted-mcp-smoke.mjs");

function smokeEnv() {
  const env = { ...process.env };
  for (const key of [
    "BRANDCODE_MCP_SMOKE_URL",
    "BRANDCODE_MCP_SMOKE_FULL_KEY",
    "BRANDCODE_MCP_SMOKE_READ_KEY",
    "BRANDCODE_MCP_SMOKE_ASSET_ID",
    "BRANDCODE_MCP_SMOKE_SKIP_FEEDBACK",
    "BRANDCODE_MCP_SMOKE_TIMEOUT_MS",
    "BRANDCODE_MCP_SMOKE_REQUIRE_TASTE_GUIDANCE",
  ]) {
    delete env[key];
  }
  return env;
}

describe("hosted MCP smoke harness", () => {
  it("prints help without hosted secrets", async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [scriptPath, "--help"],
      { cwd: repoRoot, env: smokeEnv() },
    );

    expect(stdout).toContain("BRANDCODE_MCP_SMOKE_URL");
    expect(stdout).toContain("BRANDCODE_MCP_SMOKE_FULL_KEY");
    expect(stdout).toContain("BRANDCODE_MCP_SMOKE_READ_KEY");
    expect(stdout).toContain("BRANDCODE_MCP_SMOKE_REQUIRE_TASTE_GUIDANCE");
    expect(stdout).toContain("--require-taste-guidance");
  });

  it("reports a blocked env-missing path without failing", async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [scriptPath, "--json"],
      { cwd: repoRoot, env: smokeEnv() },
    );
    const result = JSON.parse(stdout) as {
      status: string;
      checks: Array<{ name: string; status: string; missing_env?: string[] }>;
    };

    expect(result.status).toBe("blocked");
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({
      name: "environment",
      status: "blocked",
      missing_env: [
        "BRANDCODE_MCP_SMOKE_URL",
        "BRANDCODE_MCP_SMOKE_FULL_KEY",
      ],
    });
  });
});

describe("hosted smoke brand_runtime slice checks", () => {
  // The checks live in a zero-dependency .mjs shared with the smoke script.
  const load = () => import("../../scripts/hosted-runtime-checks.mjs");

  it("fails a visual slice that returns no identity colors (2026-10 regression)", async () => {
    const { evaluateRuntimeSlice } = await load();
    const verdict = evaluateRuntimeSlice("visual", {
      runtime: { slice_type: "visual" },
      runtime_origin: "hosted",
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain("no identity colors");
  });

  it("fails a full slice whose runtime was elided by the response cap", async () => {
    const { evaluateRuntimeSlice } = await load();
    const verdict = evaluateRuntimeSlice("full", {
      runtime_origin: "hosted",
      response_overflow: { runtime: { elided: true, original_chars: 277084 } },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain("elided");
  });

  it("fails a voice slice with no voice section", async () => {
    const { evaluateRuntimeSlice } = await load();
    const verdict = evaluateRuntimeSlice("voice", {
      runtime: { slice_type: "voice", taste_workflow: {} },
    });
    expect(verdict.ok).toBe(false);
  });

  it("fails a voice slice that still cuts the verbal identity to a summary", async () => {
    const { evaluateRuntimeSlice } = await load();
    const summary = evaluateRuntimeSlice("voice", {
      runtime: { voice: { verbal_identity: "x".repeat(1500), verbal_identity_truncated: true } },
    });
    expect(summary.ok).toBe(false);
    expect(summary.detail).toContain("summary");
    expect(
      evaluateRuntimeSlice("voice", {
        runtime: { voice: { verbal_identity: "x".repeat(22000), verbal_identity_truncated: false } },
      }).ok,
    ).toBe(true);
  });

  it("passes slices that carry identity and voice", async () => {
    const { evaluateRuntimeSlice } = await load();
    const runtime = {
      identity: { colors: { primary: "#0b6e4f" } },
      voice: { verbal_identity: "Calm." },
    };
    for (const slice of ["minimal", "visual", "voice", "full"]) {
      expect(evaluateRuntimeSlice(slice, { runtime }).ok, slice).toBe(true);
    }
  });

  it("checks the rules slice: content or a part list passes, errors fail, absent sections pass", async () => {
    const { evaluateRuntimeSlice } = await load();
    expect(
      evaluateRuntimeSlice("rules", {
        runtime: { slice_type: "rules", section: "index", available: true, content: { workstreams: [] } },
      }).ok,
    ).toBe(true);
    expect(
      evaluateRuntimeSlice("rules", {
        runtime: { slice_type: "rules", section: "workstream", available: true, too_large: true, parts: [] },
      }).ok,
    ).toBe(true);
    const absent = evaluateRuntimeSlice("rules", {
      runtime: { slice_type: "rules", section: "anti-patterns", available: false },
    });
    expect(absent.ok).toBe(true);
    expect(absent.detail).toContain("not available");
    expect(evaluateRuntimeSlice("rules", { error: "ucs_auth" }).ok).toBe(false);
    expect(
      evaluateRuntimeSlice("rules", { runtime: { slice_type: "rules", section: "taste-codes", available: true } }).ok,
    ).toBe(false);
  });

  it("fails a missing rules section or route when the smoke brand is known to have rules", async () => {
    const { evaluateRuntimeSlice } = await load();
    const absent = { runtime: { slice_type: "rules", section: "index", available: false } };
    expect(evaluateRuntimeSlice("rules", absent).ok).toBe(true);
    const required = evaluateRuntimeSlice("rules", absent, { requireRules: true });
    expect(required.ok).toBe(false);
    expect(required.detail).toContain("not available");
    expect(
      evaluateRuntimeSlice(
        "rules",
        { runtime: { slice_type: "rules", section: "index", available: true, content: { workstreamIds: [] } } },
        { requireRules: true },
      ).ok,
    ).toBe(true);
    // A Studio without the rules route answers an error, never "not available".
    expect(evaluateRuntimeSlice("rules", { error: "rules_route_unavailable" }).ok).toBe(false);
  });

  it("accepts a UCS runtime contract without legacy identity keys", async () => {
    const { evaluateRuntimeSlice } = await load();
    const verdict = evaluateRuntimeSlice("visual", {
      runtime: { schemaVersion: "brandcode-runtime-contract/v1", manifest: {} },
    });
    expect(verdict.ok).toBe(true);
  });
});

describe("hosted smoke taste guidance check", () => {
  const load = () => import("../../scripts/hosted-taste-guidance-check.mjs");

  it("is off unless the flag or env var asks for it", async () => {
    const { tasteGuidanceRequired } = await load();
    expect(tasteGuidanceRequired([], {})).toBe(false);
    expect(tasteGuidanceRequired(["--json"], { BRANDCODE_MCP_SMOKE_REQUIRE_TASTE_GUIDANCE: "0" })).toBe(false);
    expect(tasteGuidanceRequired(["--require-taste-guidance"], {})).toBe(true);
    expect(tasteGuidanceRequired([], { BRANDCODE_MCP_SMOKE_REQUIRE_TASTE_GUIDANCE: "1" })).toBe(true);
    expect(tasteGuidanceRequired([], { BRANDCODE_MCP_SMOKE_REQUIRE_TASTE_GUIDANCE: " TRUE " })).toBe(true);
  });

  it("passes when guidance is available or reachable but empty", async () => {
    const { evaluateTasteGuidance } = await load();
    expect(evaluateTasteGuidance(["available", "available"], { required: true })).toMatchObject({
      status: "pass",
      evidence: { taste_guidance_status: "available" },
    });
    expect(evaluateTasteGuidance(["empty", "empty"], { required: true })).toMatchObject({
      status: "pass",
      evidence: { taste_guidance_status: "empty" },
    });
  });

  it("skips unavailable guidance by default and fails it when required", async () => {
    const { evaluateTasteGuidance } = await load();
    expect(evaluateTasteGuidance(["available", "unavailable"])).toMatchObject({
      status: "skipped",
      evidence: { taste_guidance_status: "unavailable", taste_guidance_required: false },
    });
    expect(evaluateTasteGuidance(["unavailable"], { required: true })).toMatchObject({
      status: "fail",
      evidence: { taste_guidance_status: "unavailable", taste_guidance_required: true },
    });
    expect(evaluateTasteGuidance([null, undefined], { required: true })).toMatchObject({
      status: "fail",
      evidence: { taste_guidance_status: null },
    });
  });
});

describe("hosted smoke against a local hosted server", () => {
  let hosted: http.Server;
  let ucs: http.Server;
  let endpoint = "";

  function listen(server: http.Server): Promise<number> {
    return new Promise((done) => {
      server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port));
    });
  }

  beforeAll(async () => {
    // Stand-in for Brandcode Studio: history reads and writes only.
    ucs = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.method === "GET" ? { history: [] } : { ok: true }));
    });
    const ucsPort = await listen(ucs);
    const options: RouterOptions = {
      environment: "staging",
      ucsBaseUrl: `http://127.0.0.1:${ucsPort}`,
      ucsServiceToken: "svc-token-0123456789",
      rateLimit: false,
      allowedHosts: [],
      validateToken: async (token) => ({
        token,
        keyId: "smoke-key",
        scopes: ["read", "check", "feedback"],
        allowedSlugs: ["acme"],
        environment: "staging",
      }),
      fetchBrandPackage: async () =>
        ({
          runtime: {
            version: "1.0.0",
            client_name: "Acme",
            compiled_at: "2026-04-19T00:00:00.000Z",
            sessions_completed: 1,
            identity: {
              colors: { primary: "#0b6e4f" },
              typography: { heading: "Inter" },
              logo: null,
            },
            visual: null,
            voice: { verbal_identity: "Calm." },
            strategy: null,
          },
        }) as never,
      fetchTasteGuidance: async () => {
        throw new Error("guidance route not deployed");
      },
    };
    hosted = createHttpServer(options);
    const port = await listen(hosted);
    options.allowedHosts!.push(`127.0.0.1:${port}`);
    endpoint = `http://127.0.0.1:${port}/acme`;
  });

  afterAll(async () => {
    await new Promise((done) => hosted.close(done));
    await new Promise((done) => ucs.close(done));
  });

  async function runSmoke(extraEnv: Record<string, string> = {}) {
    const env = {
      ...smokeEnv(),
      BRANDCODE_MCP_SMOKE_URL: endpoint,
      BRANDCODE_MCP_SMOKE_FULL_KEY: "bck_test_smoke",
      BRANDCODE_MCP_SMOKE_SKIP_FEEDBACK: "1",
      ...extraEnv,
    };
    let stdout: string;
    let code = 0;
    try {
      ({ stdout } = await execFileAsync(process.execPath, [scriptPath, "--json"], {
        cwd: repoRoot,
        env,
      }));
    } catch (error) {
      const failed = error as { stdout: string; code: number };
      stdout = failed.stdout;
      code = failed.code;
    }
    const result = JSON.parse(stdout) as {
      checks: Array<Record<string, unknown> & { name: string; status: string }>;
    };
    const byName = (name: string) => result.checks.find((item) => item.name === name);
    return { code, byName };
  }

  it("records taste_guidance_status and skips unavailable guidance by default", async () => {
    const { code, byName } = await runSmoke();
    expect(byName("brand_runtime_full")).toMatchObject({
      status: "pass",
      taste_guidance_status: "unavailable",
    });
    expect(byName("brand_runtime_voice")).toMatchObject({
      taste_guidance_status: "unavailable",
    });
    expect(byName("taste_guidance")).toMatchObject({
      status: "skipped",
      taste_guidance_status: "unavailable",
      taste_guidance_required: false,
    });
    expect(byName("taste_guidance")?.detail).toContain("not enforced");
    expect(code).not.toBe(1);
  }, 60_000);

  it("fails when the strict taste guidance check is turned on", async () => {
    const { code, byName } = await runSmoke({
      BRANDCODE_MCP_SMOKE_REQUIRE_TASTE_GUIDANCE: "1",
    });
    expect(byName("taste_guidance")).toMatchObject({
      status: "fail",
      taste_guidance_status: "unavailable",
      taste_guidance_required: true,
    });
    expect(code).toBe(1);
  }, 60_000);
});
