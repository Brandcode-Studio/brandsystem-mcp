/**
 * Hosted MCP AgentRun telemetry.
 *
 * Emits one AgentRunHistoryEntry-shaped record to UCS per hosted tool call,
 * via the same ucs-history-post.ts helper feedback-fetcher.ts's
 * appendHostedFeedback() uses (same endpoint, envelope, auth, timeout).
 *
 * Fire-and-forget, fail-open: emitAgentRunRecord() intentionally does not
 * await the POST settling. The caller (the server.tool wrapper in server.ts)
 * must be able to return the tool's real MCP response without ever waiting
 * on this network call. Any failure here (network error, non-2xx) is
 * swallowed after a best-effort console.error — it must never surface as an
 * error to the MCP client or delay the response. The raw bearer token and
 * ucsServiceToken are never interpolated into a log line.
 */
import { randomUUID } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { BrandcodeMcpAuthInfo, HostedBrandContext } from "./types.js";
import { postUcsHistoryEntry } from "./ucs-history-post.js";
import { strictInputSchema } from "../lib/tool-schema.js";

export const HOSTED_AGENT_RUN_TELEMETRY_STATUS = "active";

/** Hosted tools that only read (and say so in their MCP annotations). */
export const READ_ONLY_HOSTED_TOOLS: ReadonlySet<string> = new Set([
  "brand_runtime",
  "brand_search",
  "brand_check",
  "brand_status",
  "list_brand_assets",
  "get_brand_asset",
  "brand_history",
]);

export interface AgentRunRecordInput {
  ucsBaseUrl: string;
  ucsServiceToken: string;
  slug: string;
  tool: string;
  outcome: "ok" | "auth_error" | "upstream_error" | "tool_error" | "stub";
  latencyMs: number;
  auth: BrandcodeMcpAuthInfo;
  /** Server-generated id for this tool call (never client-controlled). */
  requestId: string;
  /**
   * The client's JSON-RPC id, kept for correlation only when it is short
   * (see boundedClientRequestId). Null/undefined = dropped.
   */
  clientRequestId?: string | null;
  errorMessage?: string;
}

/** Longest client JSON-RPC id stored alongside a telemetry record. */
export const MAX_CLIENT_REQUEST_ID_LENGTH = 64;
const MAX_ERROR_MESSAGE_LENGTH = 500;

/**
 * Keep a client-supplied JSON-RPC id only when it is a short string/number.
 * Anything longer, non-scalar, or containing control characters is dropped —
 * a client must not be able to write unbounded data into UCS history.
 */
export function boundedClientRequestId(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value);
  if (text.length === 0 || text.length > MAX_CLIENT_REQUEST_ID_LENGTH) {
    return null;
  }
  if (/[\u0000-\u001F\u007F]/.test(text)) return null;
  return text;
}

/**
 * Build the AgentRunHistoryEntry-shaped POST body for one hosted tool call.
 *
 * Mirrors the entry shape brand_feedback's buildFeedbackEntry() sends:
 * `run.surface` AND `run.context.surface`/`run.context.surfaceId` are both
 * set to "mcp-hosted" so brand_history's `?surface=mcp-hosted` filter (see
 * history-fetcher.ts) matches these entries too.
 */
function buildAgentRunEntry(input: AgentRunRecordInput): Record<string, unknown> {
  const now = new Date().toISOString();
  const runId = `mcp-run-${input.tool}-${randomUUID()}`;
  const status = input.outcome === "ok" ? "completed" : "failed";
  const resultSummary =
    input.outcome === "ok"
      ? `Hosted MCP tool ${input.tool} completed`
      : `Hosted MCP tool ${input.tool} failed (${input.outcome})`;

  return {
    run: {
      id: runId,
      status,
      startedAt: now,
      completedAt: now,
      surface: "mcp-hosted",
      taskPreset: `mcp_hosted_${input.tool}`,
      tool: input.tool,
      resultSummary,
      context: {
        brandSlug: input.slug,
        surface: "mcp-hosted",
        surfaceId: "mcp-hosted",
        surfaceLabel: "Brandcode MCP hosted tool call",
        freshnessState: "live",
        keyId: input.auth.keyId,
        // Per-person audit for sign-in requests: who, with which client,
        // in which role. Key requests carry the key id only, as before.
        credential: input.auth.keySource === "sign_in" ? "sign_in" : "key",
        ...(input.auth.keySource === "sign_in" && input.auth.person
          ? {
              personId: input.auth.person.userId,
              personRole: input.auth.person.role,
              clientId: input.auth.person.clientId,
            }
          : {}),
        environment: input.auth.environment,
        requestId: input.requestId,
        ...(input.clientRequestId
          ? { clientRequestId: input.clientRequestId }
          : {}),
      },
      telemetry: {
        outcome: input.outcome,
        durationMs: input.latencyMs,
        failureKind: input.outcome === "ok" ? null : input.outcome,
        errorMessage:
          typeof input.errorMessage === "string"
            ? input.errorMessage.slice(0, MAX_ERROR_MESSAGE_LENGTH)
            : null,
      },
      trustEnvelopeId: null,
      receiptIds: [],
      approvalState: null,
    },
    replay: null,
    trustEnvelope: null,
    approvalRequest: null,
    receipts: [],
    proposal: null,
    portableReceiptChain: null,
  };
}

/**
 * POST one AgentRun telemetry record to UCS. Fire-and-forget from the
 * caller's perspective: the returned promise resolves as soon as the POST is
 * dispatched to the event loop, not when the network call settles. Errors
 * (thrown or non-2xx) are caught inside and logged without the raw tokens.
 *
 * The dispatched promise is registered with Vercel's waitUntil() so a Fluid
 * Compute isolate freezing immediately after the tool's response is sent
 * doesn't kill the POST mid-flight -- without this, telemetry delivery would
 * be a race against isolate teardown on every hosted request. waitUntil()
 * is a safe no-op outside a real Vercel request context (tests, local/stdio
 * mode), so this never affects non-hosted execution.
 */
export async function emitAgentRunRecord(
  input: AgentRunRecordInput,
): Promise<void> {
  const entry = buildAgentRunEntry(input);

  // Intentionally not awaited by the caller: this promise chain runs on its
  // own and can never delay or throw into the tool's actual MCP response.
  const pending = postUcsHistoryEntry({
    ucsBaseUrl: input.ucsBaseUrl,
    ucsServiceToken: input.ucsServiceToken,
    slug: input.slug,
    entry,
  })
    .then((response) => {
      if (!response.ok) {
        console.error(
          `[brandcode-mcp] AgentRun telemetry POST failed for tool "${input.tool}" (slug "${input.slug}"): UCS returned ${response.status}`,
        );
      }
    })
    .catch((err) => {
      console.error(
        `[brandcode-mcp] AgentRun telemetry POST errored for tool "${input.tool}" (slug "${input.slug}"): ${(err as Error).message}`,
      );
    });

  waitUntil(pending);
}

/**
 * Classify a hosted tool's result into an AgentRunRecordInput["outcome"].
 *
 * Hosted tool handlers built via buildResponse() never throw for expected
 * failure paths (auth/upstream/validation) — they encode failure as
 * `data.error: <code>` in the returned MCP content. A thrown exception means
 * the tool failed to produce a structured response at all, which is treated
 * as a tool_error at this boundary. The `insufficient_scope` code is the one
 * auth-boundary error code hosted tools return (see scope.ts); everything
 * else with an `error` key that came from a UCS/fetch failure is
 * upstream_error, and any other `error` key is a generic tool_error.
 *
 * A coded refusal from a hosted taste route carries Studio's own code as
 * `error` and its HTTP status as `upstream_status`. A 4xx refusal is Studio
 * saying no (tool_error); a 5xx is Studio failing, such as a store it could
 * not write (sink_failed, review_failed, review_unavailable), so any
 * `upstream_status` of 500 or more is upstream_error whatever the code.
 */
const AUTH_ERROR_CODES = new Set(["insufficient_scope"]);

const UPSTREAM_ERROR_CODES = new Set([
  "fetch_failed",
  "auto_fetch_failed",
  "ucs_error",
  "ucs_auth",
  "ucs_unreachable",
  "network_error",
  "hosted_brand_not_found",
  "ucs_history_contract_error",
  "capture_failed",
  "review_failed",
]);

function extractError(
  result: unknown,
): { code: string; upstreamStatus: number | null } | null {
  if (!result || typeof result !== "object") return null;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = content[0] as { type?: string; text?: string } | undefined;
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    return null;
  }
  try {
    const parsed = JSON.parse(first.text) as Record<string, unknown>;
    const error = parsed.error;
    if (typeof error !== "string") return null;
    const upstreamStatus = parsed.upstream_status;
    return {
      code: error,
      upstreamStatus:
        typeof upstreamStatus === "number" && Number.isFinite(upstreamStatus)
          ? upstreamStatus
          : null,
    };
  } catch {
    return null;
  }
}

export function classifyToolOutcome(
  result: unknown,
): AgentRunRecordInput["outcome"] {
  const error = extractError(result);
  if (!error) return "ok";
  if (AUTH_ERROR_CODES.has(error.code)) return "auth_error";
  if (UPSTREAM_ERROR_CODES.has(error.code)) return "upstream_error";
  if (error.upstreamStatus !== null && error.upstreamStatus >= 500) {
    return "upstream_error";
  }
  return "tool_error";
}

/**
 * Minimal shape of the two `server.tool()` call conventions every hosted
 * tool file actually uses today:
 *   - tool(name, description, paramsShape, callback)  (9 of 10 tools)
 *   - tool(name, description, callback)                (brand_status)
 *
 * The MCP SDK's real `.tool()` has 6 overloads total (including 5-arg forms
 * that add per-tool `annotations`) and is itself `@deprecated` in favor of
 * `registerTool()`, which this wrapper does not intercept at all. If a
 * future hosted tool adopts either an unmodeled overload or `registerTool()`,
 * `wrapForUnknownShape` below throws a clear, named error at registration
 * time rather than silently skipping telemetry for that tool — a loud
 * failure here is far cheaper to diagnose than a quiet observability gap
 * discovered later.
 */
type AnyToolCallback = (...args: unknown[]) => unknown;

interface TelemetryToolServer {
  tool(name: string, description: string, callback: AnyToolCallback): unknown;
  tool(
    name: string,
    description: string,
    paramsShape: Record<string, unknown>,
    callback: AnyToolCallback,
  ): unknown;
}

/**
 * Wraps every `server.tool(...)` registration with AgentRun telemetry
 * timing + emission, without editing any of the 10 individual hosted tool
 * files (KTD1's single choke point).
 *
 * Call sequence (see server.ts's `createHostedServer`):
 *   wrapServerWithTelemetry(server, context);  // patches server.tool in place
 *   registerHostedTools(server, context);      // each registerXxx() call below
 *                                               // now goes through the patched
 *                                               // tool(), picking up telemetry
 *
 * Single-call invariant: this mutates `server.tool` in place and must be
 * called exactly once per `McpServer` instance, before any tool
 * registration. Today that holds because `createHostedServer` builds a
 * fresh `McpServer` per HTTP request (see router.ts) and calls this
 * function exactly once. Calling it twice on the same instance would
 * double-wrap every subsequent registration, silently emitting two
 * telemetry records per tool call.
 */
export function wrapServerWithTelemetry(
  server: McpServer,
  context: HostedBrandContext,
): McpServer {
  const target = server as unknown as TelemetryToolServer;
  const ALREADY_WRAPPED = Symbol.for("brandcode-mcp.telemetry-wrapped");
  if ((target as unknown as Record<symbol, boolean>)[ALREADY_WRAPPED]) {
    throw new Error(
      "wrapServerWithTelemetry called twice on the same McpServer instance " +
        "-- each hosted server must be wrapped exactly once, before any " +
        "tool registration.",
    );
  }
  (target as unknown as Record<symbol, boolean>)[ALREADY_WRAPPED] = true;

  const originalTool = target.tool.bind(target);
  const registerToolBound = (
    server as unknown as {
      registerTool: (name: string, config: Record<string, unknown>, cb: unknown) => unknown;
    }
  ).registerTool.bind(server);

  /**
   * MCP tool annotations. The tools that only read are marked read-only so
   * ChatGPT does not ask the person to confirm each one; capture, review and
   * feedback write and stay unmarked (clients treat that as a write).
   */
  function annotationsFor(name: string): { readOnlyHint: true } | undefined {
    return READ_ONLY_HOSTED_TOOLS.has(name) ? { readOnlyHint: true } : undefined;
  }

  function instrument(name: string, callback: AnyToolCallback): AnyToolCallback {
    return async (...args: unknown[]) => {
      const startedAt = Date.now();
      // The MCP SDK's RequestHandlerExtra (last callback arg) carries the
      // client's JSON-RPC id regardless of which tool.tool() overload was
      // used. It is client-controlled and unbounded, so the record's
      // requestId is always server-generated; the client id is kept only
      // when short.
      const extra = args[args.length - 1] as
        | { requestId?: unknown }
        | undefined;
      const requestId = randomUUID();
      const clientRequestId = boundedClientRequestId(extra?.requestId);

      try {
        const result = await callback(...args);
        const outcome = classifyToolOutcome(result);
        void emitAgentRunRecord({
          ucsBaseUrl: context.ucsBaseUrl,
          ucsServiceToken: context.ucsServiceToken,
          slug: context.slug,
          tool: name,
          outcome,
          latencyMs: Date.now() - startedAt,
          auth: context.auth,
          requestId,
          clientRequestId,
        });
        return result;
      } catch (err) {
        void emitAgentRunRecord({
          ucsBaseUrl: context.ucsBaseUrl,
          ucsServiceToken: context.ucsServiceToken,
          slug: context.slug,
          tool: name,
          outcome: "tool_error",
          latencyMs: Date.now() - startedAt,
          auth: context.auth,
          requestId,
          clientRequestId,
          errorMessage: (err as Error)?.message ?? "unknown tool error",
        });
        throw err;
      }
    };
  }

  target.tool = ((...toolArgs: unknown[]) => {
    const [name, description, third, fourth] = toolArgs as [
      string,
      string,
      unknown,
      unknown,
    ];
    if (typeof third === "function") {
      // tool(name, description, callback) — the zero-arg-schema overload.
      // Registered through registerTool (same empty input schema) so it can
      // carry annotations.
      const annotations = annotationsFor(name);
      if (annotations) {
        return registerToolBound(
          name,
          { description, annotations },
          instrument(name, third as AnyToolCallback),
        );
      }
      return originalTool(name, description, instrument(name, third as AnyToolCallback));
    }
    if (typeof fourth === "function" && third && typeof third === "object") {
      // tool(name, description, paramsShape, callback)
      // registerTool (not the legacy tool() overload, which only accepts raw
      // shapes) so the advertised input schema stays a closed object under
      // zod 4 — see strictInputSchema.
      const annotations = annotationsFor(name);
      return registerToolBound(
        name,
        {
          description,
          inputSchema: strictInputSchema(third),
          ...(annotations ? { annotations } : {}),
        },
        instrument(name, fourth as AnyToolCallback),
      );
    }
    // Neither modeled shape matched -- fail loudly rather than silently
    // wrapping a non-function and losing telemetry for this tool. See the
    // module-level comment on TelemetryToolServer for which SDK overloads
    // this wrapper does and doesn't model.
    throw new Error(
      `wrapServerWithTelemetry: tool "${String(name)}" was registered with ` +
        "an unrecognized server.tool() calling convention (expected " +
        "(name, description, callback) or (name, description, paramsShape, " +
        "callback)). Extend the wrapper in src/hosted/telemetry.ts before " +
        "using a new overload here.",
    );
  }) as TelemetryToolServer["tool"];

  return server;
}
