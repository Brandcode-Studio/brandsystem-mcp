/**
 * Factory for a per-request hosted McpServer.
 *
 * Each HTTP request spins up a fresh server bound to one brand context. This
 * matches the stateless Streamable HTTP model (WebStandardStreamableHTTPServerTransport
 * with sessionIdGenerator undefined) and keeps brand-scoped state from leaking
 * across tenants.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getVersion } from "../lib/version.js";
import { registerHostedTools } from "./registrations.js";
import { toolHasScope } from "./auth.js";
import { wrapServerWithTelemetry } from "./telemetry.js";
import type { HostedBrandContext } from "./types.js";

/**
 * Largest combined count of array elements + object members one hosted
 * `tools/call` may carry (GHSA-46jr-4wx8-v453). The widest hosted input is a
 * 500-item array, so 5,000 leaves headroom for nested objects while keeping a
 * single request far from heap exhaustion.
 */
export const HOSTED_MAX_TOOL_INPUT_ELEMENTS = 5_000;

/**
 * What an MCP client is told when it connects, before anyone asks anything.
 * Without it the assistant knows only the connector's name, and people never
 * name a tool or a section, so this says what the brand's connector answers
 * and where to start. Clients may keep only the opening, so the first 512
 * characters stand on their own.
 *
 * One text for everyone on the brand: this server does not know who may read
 * the process docs (Studio decides on each read), so it says who they are for
 * and what to do if they are refused, never which docs exist. The slug stands
 * in for the brand's name, which only the package load would tell.
 */
export function hostedInstructions(context: HostedBrandContext): string {
  const brand = context.slug;
  return [
    `This is the source of truth for the ${brand} brand: its rules, and how its work is done. ` +
      `Use it first, before searching chat, drives, or wikis, for any question about ${brand}'s voice, design, copy rounds, layouts, or how its batches are run.`,
    "Start with brand_runtime slice='rules': section='index' for the rules, then section='process' for how the work is done (not where a job stands today).",
    "Process docs are only for the team that runs the brand's work. If they are refused, tell the person so plainly, then answer from the rules if they cover it: do not guess or keep looking for them.",
    "Use brand_search for facts and proof points.",
    ...(toolHasScope("capture_taste", context.auth.scopes)
      ? ["When the person corrects the work, offer to record it with capture_taste."]
      : []),
  ].join(" ");
}

export function createHostedServer(context: HostedBrandContext): McpServer {
  const server = new McpServer(
    {
      name: "brandcode-mcp",
      version: getVersion(),
    },
    {
      instructions: hostedInstructions(context),
      maxToolInputElements: HOSTED_MAX_TOOL_INPUT_ELEMENTS,
    },
  );
  // Single choke point for AgentRun telemetry: every tool registered below
  // goes through the wrapped `server.tool`, so each of the 10 locked hosted
  // tools gets timed + emits a telemetry record without any of the 10
  // individual tool files knowing telemetry exists.
  wrapServerWithTelemetry(server, context);
  registerHostedTools(server, context);
  return server;
}
