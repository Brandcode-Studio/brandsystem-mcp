# Brandcode MCP Phase 0 Lock

**Status:** Locked for S009 G-5b Phase 1  
**Date:** 2026-04-19  
**Source charter:** `/Users/jasonlankow/Desktop/UCS/brand-os/s009-brandcode-mcp-discovery-charter-v0.1.md`  
**Scope:** Resolves the Section 14 operator-review questions before the staging prototype.

## Decision Summary

Phase 0 confirms the charter direction: `@brandsystem/mcp` remains the local **Build** MCP, while Brandcode MCP becomes the hosted **Use** MCP. The products are complementary, share governance data through Brandcode Studio, and should be listed side by side without migration pressure.

| Question | Lock |
| --- | --- |
| Product frame | Build / Use / Evolve is accepted. Brandcode MCP v1 owns Use only. |
| Tool surface | Locked at 8 tools for v1. No tool #9 or #10. Later addenda (below) deliberately add `capture_taste` as #9 and `review_taste` as #10, each under its own scope. |
| Naming | Package `@brandcode/mcp`, binary `brandcode-mcp`, listing name "Brandcode MCP". |
| URL | Production `https://mcp.brandcode.studio/{slug}`. Staging `https://mcp.staging.brandcode.studio/{slug}` (retired on 2026-12-03). |
| Hosting | Vercel Fluid Compute is the primary target. Fly.io remains the fallback if the Vercel spike fails in deployment. |
| Pricing | Product intent: free in v1 for active Brandcode Studio brands, protected by rate limits and per-brand caps. Public pricing copy remains gated by hosted-service terms and rate-limit approval. |
| Migration story | "Two MCPs, one brand." `@brandsystem/mcp` builds and syncs; Brandcode MCP uses the live hosted brand from authorized MCP clients. |

## Locked Tool Surface

The hosted MCP registers exactly these 8 tools in v1:

| Tool | Scope | Write behavior |
| --- | --- | --- |
| `brand_runtime` | Fetch governed runtime slices: `full`, `visual`, `voice`, `minimal`, and `rules` (one section of the brand's compiled working rules per call, chosen with a closed `section` selector). | Read-only |
| `brand_search` | Query narratives, proof points, application rules, and governed brand knowledge with provenance. | Read-only |
| `brand_check` | Validate draft text, color, font, and CSS against live governance. Mirrors the `@brandsystem/mcp` signature. | Read-only |
| `brand_status` | Return connection metadata, freshness, rate-limit state, and available scopes. | Read-only |
| `list_brand_assets` | Paginated asset catalog with category and lifecycle filters. | Read-only |
| `get_brand_asset` | Fetch specific package-safe asset delivery references and metadata. | Read-only |
| `brand_feedback` | Append an observation or proposal to the governance review queue without mutating canon. | Append-only |
| `brand_history` | Return recent MCP runs scoped by API key and brand permissions. | Read-only |

Addendum, runtime rules slice (2026-11-23): `brand_runtime` takes `slice: "rules"` with a closed `section` selector (`index`, `workstreams`, `workstream`, `taste-codes`, `anti-patterns`, `application-rules`, `memory-index`, `memory`) and optional `id` and `part` strings that are length-capped and pattern-checked. Each call returns one section, held under the response cap. This is a slice of an existing tool under the existing `read` scope, not a new tool: the registered hosted surface does not grow, and the registration lock test still pins the tool count.

Addendum, process docs and approved captures (2026-12-28): the rules slice gains two sections. `process` serves a brand's internal process docs (a list, filtered by an optional `workstream`, or one doc by `id` and `part`) to only the team that runs this brand's work. It is the one section that also sends the person's key or vouched sign-in; Brandcode Studio decides on every call, and there is no new key scope. `approved-captures` lists the taste captures a reviewer approved that the compiled memories do not hold yet. `part` is also accepted with `workstreams`, for the keys no single workstream owns. The tool count and the `read` scope are unchanged.

Addendum, leading to the process docs (2026-12-28): people ask how the work is done in their own words and never name a tool or section, so the server leads there. It sends `instructions` on `initialize` (what this brand's connector answers, to use it first, where to start; one text for everyone on the brand, never naming a doc). `brand_search` puts a matching process doc first for a person Brandcode Studio lets read them, with the call that reads it, when the question is plainly about the work or is only a workstream's name; any other question, and `evidence_retrieval` or `asset_retrieval` mode, keeps its hits as they are and at most gains a next step naming the doc. Every result's next steps name `section: "process"`. For everyone else the result is otherwise unchanged. No tool or scope is added.

Addendum, taste capture: `capture_taste` (tool #9) under its own `capture` scope queues an attribute-level taste judgment for human review in Brandcode Studio. It never promotes anything to canon.

Addendum, taste review (2026-12-02): `review_taste` (tool #10) under a new `review` scope is a second, deliberately requested hosted write. It lists the hosted taste captures waiting for review and records one named reviewer's decision (approve, defer, or reject) on one item per call. Its four actions are one capability under one scope, the way `brand_runtime` slices are one tool, not four tools. An approval makes the item reviewed taste guidance that agents receive; it is never a canonical governance change, so the canonical-mutation rejection below stays true. The authority checks live in the Brandcode server, not in the MCP: every call carries the hosted service token and the person's own key, and Brandcode Studio checks on every call that the key is current, bound to the brand, carries `review` scope, and belongs to a person on the brand's reviewer list, and decides which items that person may decide. The MCP's key-validation cache (30 seconds for a valid key) affects only its local scope gate; Studio reads the key fresh, so a revoked key or a person removed from the reviewer list is refused on the next decision. The registration lock test pins 10 tools.

Rejected for v1:

- Build, extraction, compile, and local filesystem tools. Those stay in `@brandsystem/mcp`.
- Canonical governance mutation. Brand Console remains the place where canonical changes are approved.
- Separate `brand_proof_check` or `brand_narrative_routing` tools. Their use cases fold into `brand_check` and `brand_search` for v1.
- Public unauthenticated share-token read mode. API-key auth ships first; public read can be revisited after real usage.

## Auth And URL Contract

Clients connect to:

```text
https://mcp.brandcode.studio/{slug}
Authorization: Bearer bck_live_...
```

Staging uses:

```text
https://mcp.staging.brandcode.studio/{slug}
Authorization: Bearer bck_test_...
```

API keys are per brand and scope-based:

- `read`: `brand_runtime`, `brand_search`, `brand_status`, `list_brand_assets`, `get_brand_asset`, `brand_history`
- `check`: adds `brand_check`
- `feedback`: adds `brand_feedback`
- `capture` (addendum): adds `capture_taste`
- `review` (addendum, 2026-12-02): adds `review_taste`. A review key belongs to one named person and one brand; Brandcode Studio checks it on every review call.

The key format remains `bck_live_{32-byte-base62}` for production and `bck_test_{...}` for staging. Keys are hashed at rest in Brand Console.

## Fluid Compute Spike

Phase 0 validated the minimum transport shape locally against `@modelcontextprotocol/sdk@1.27.0`:

- Stateless `StreamableHTTPServerTransport`
- Bearer auth gate before MCP request handling
- Path-scoped brand slug route
- MCP client connect, `listTools`, and `callTool`
- Unauthorized request returns `401`

Observed local result:

```json
{
  "ok": true,
  "status": 401,
  "toolCount": 1,
  "elapsedMs": 60,
  "result": {
    "ok": true,
    "slug": "acme",
    "provider": "mcp",
    "surface": "mcp-hosted"
  }
}
```

Interpretation: the SDK, stateless Streamable HTTP transport, and bearer-auth composition are viable for the Phase 1 prototype. The local elapsed time is not a production latency claim. Phase 1 still must verify the same route in Vercel Fluid Compute with real deployment limits, response streaming, and Brand Console fetches.

## Phase 1 Handoff

Phase 1 should build the staging prototype, not reopen product naming or tool-surface scope.

Minimum sprint-gate path:

1. Add a hosted HTTP entry that serves `/{slug}` with stateless Streamable HTTP.
2. Register the 8-tool hosted subset from a dedicated hosted registration module.
3. Implement `bck_test_...` bearer auth with per-brand scopes.
4. Fetch live Brandcode Studio governance for at least `brand_status` and `brand_runtime`.
5. Emit `AgentRunRecord` with `provider: "mcp"` and `surface: "mcp-hosted"`.
6. Deploy to `https://mcp.staging.brandcode.studio/{slug}`.
7. Prove one live-governance tool call from a real MCP client, then keep repeatable proof in-repo through `npm run smoke:hosted-mcp`.

Phase 1 can ship the sprint gate when at least one tool answers from live governance in staging. The full v0.1 is complete when all 8 tools, auth failures, scopes, rate limits, and observability are covered.

## Directory Positioning Lock

Tagline:

```text
Your brand, live in every AI tool.
```

Short listing description:

```text
Brandcode MCP connects any MCP-capable AI tool to a live governed brand in Brandcode Studio. Use it when a team already has a hosted brand and wants Claude, ChatGPT, Cursor, or other agents to fetch current runtime, search approved knowledge, check draft output, retrieve assets, and leave feedback without copying guidelines between tools.
```

Cross-reference line for Brandcode MCP listings:

```text
Building a new brand? Use @brandsystem/mcp to extract, compile, and sync your brand system first.
```

Cross-reference line for `@brandsystem/mcp` listings:

```text
Already have a hosted Brandcode Studio brand? Brandcode MCP connects your live brand to authorized MCP clients.
```
