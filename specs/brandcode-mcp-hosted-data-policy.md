# Brandcode MCP Hosted Data Policy

**Status:** Draft public policy; release still blocked
**Date:** 2026-05-11
**Applies to:** hosted `@brandcode/mcp` Use MCP
**Release posture:** no public release, npm publish, package listing, MCP
directory submission, or public listing change until Jason explicitly approves.

## Executive Readout

The hosted Brandcode Use MCP is approved for authorized pre-release access
only. It is bearer-key gated, brand-scoped, and limited to the locked v0.1
read/check/feedback surface.

This policy records the current data-handling truth for pre-release review. It
does not finalize public launch terms. Final deletion/export language, support
SLA, package/source posture, directory metadata, and explicit Jason release
approval remain blockers before any public launch claim.

## Data Ownership

Brand/runtime data, brand assets, feedback, and history remain client-owned or
client-controlled. Brandcode uses hosted runtime data only to serve MCP tools,
governance workflows, review context, and operational safety controls for the
authorized brand.

Installing or publishing source/package code must not imply public entitlement
to hosted Brandcode MCP service access. Hosted service access, bearer-key
authorization, account/brand eligibility, and service terms stay separate from
the source/package license posture.

## Access And Scope

- Hosted clients use `Authorization: Bearer ...` on a brand-scoped route.
- Staging keys use `bck_test_`; production keys use `bck_live_`.
- Keys are scoped to allowed brand slugs and to `read`, `check`, `feedback`,
  `capture`, and/or `review` capability groups.
- The locked hosted tool surface is 10 tools: the original eight
  (`brand_runtime`, `brand_search`, `brand_check`, `brand_status`,
  `list_brand_assets`, `get_brand_asset`, `brand_feedback`, and
  `brand_history`), plus `capture_taste` under `capture` scope and
  `review_taste` under `review` scope (Phase 0 lock addenda).
- Hosted AgentRun telemetry is active: each hosted tool call appends one
  record (tool name, outcome, duration, brand slug, non-secret key id, request
  id) to Brandcode Studio history. Tool arguments, keys, and service tokens
  are never part of it.
- Every hosted write is review-only. `brand_feedback` appends review input,
  `capture_taste` queues a taste capture for human review, and `review_taste`
  records a named reviewer's decision on one queued capture. None of them
  changes canonical governance.

## Taste Capture And Review Policy

`capture_taste` sends one attribute-level judgment (candidate reference,
verdict, reason, optional context and optional classification: domain, origin,
suggested reach, workstream, batch id, and a short source reference) to
Brandcode Studio, which queues it for human review. The classification is a
suggestion for the reviewer and is never served to agents as guidance.

`review_taste` lists the queued captures a reviewer can see and records that
reviewer's decision on one capture per call:

- the hosted MCP sends the person's own key to Brandcode Studio in a separate
  request header on taste capture and taste review calls only, so Studio can
  record who captured or decided an item; the key never appears in a URL, a
  request body, a tool response, or telemetry. Only a key that Brandcode
  Studio's key store validated is sent; a staging key seeded on the hosted
  server is unknown to Studio and is never sent;
- Brandcode Studio makes every authority decision (key validity, brand
  binding, `review` scope, the brand's reviewer list, domain coverage,
  self-approval, the text-hash precondition, and an hourly decision cap) and
  keeps a durable receipt of each decision that names the reviewer;
- an approved capture becomes reviewed taste guidance that agents receive
  from the next request; project-reach approvals are never served as
  guidance; nothing changes canonical governance;
- a reviewer approves only text they could read in full: an item whose text
  is cut to fit the review list is shown as truncated, cannot be approved
  from an MCP client, and is decided in Brandcode Studio, which shows the
  full text; it can still be deferred or rejected;
- a rejected capture returns to the review queue after 30 days, and a deferral
  always carries its number of days;
- capture text, labels, and notes returned to agents are cleaned, capped,
  quoted as data, and carried with a data-not-instructions notice;
- revoking a key or removing a person from a brand's reviewer list takes
  effect in Brandcode Studio on the next call. The hosted MCP caches a valid
  key for up to 30 seconds for its own local scope gate only.

## Feedback Policy

`brand_feedback` records explicit operator-submitted observations or proposals
to UCS AgentRun history for review. It is append-only review input. It does not
approve, apply, or mutate canonical governance.

Pre-release retention posture:

- feedback is retained as review-oriented UCS history so Brandcode operators
  can inspect product friction, proposed governance changes, and support
  evidence;
- feedback responses expose a feedback id, receipt id, append status, and
  review posture;
- URL-like evidence strings are redacted before storage or response projection;
- feedback remains scoped to the authorized brand and key posture.

Public launch blocker:

- final retention duration, deletion request handling, export package format,
  support SLA, and any legal/subprocessor wording for feedback are not approved
  for launch copy yet.

## History Policy

`brand_history` is read-only. It returns compact UCS AgentRun summaries scoped
to the authorized brand and key posture. It summarizes receipt-chain metadata
instead of returning large nested blobs, redacts URL-like strings, and avoids
returning raw private/provider URLs, raw custody paths, service tokens, or large
support/verification payloads.

Pre-release retention posture:

- history is retained as review-oriented UCS AgentRun history;
- hosted MCP returns compact summaries only;
- cursor support is not reported by UCS yet, so `next_cursor` remains null;
- hosted telemetry writes remain deferred.

Public launch blocker:

- final history retention duration, deletion request handling, export package
  format, support SLA, and any legal/subprocessor wording for history are not
  approved for launch copy yet.

## Runtime Rules Slice

`brand_runtime` with `slice: "rules"` returns one section of the authorized
brand's compiled working rules per call: an index, the visual workstream
rules, taste codes, anti-patterns, application rules, the brand's taste
memories, the approved taste captures not compiled into them yet, and, for the
team that runs this brand's work, its internal process docs. It sits under the existing
`read` scope; it is not a new hosted tool.

- The hosted MCP reads each section from Brandcode Studio's hosted rules route
  with the same service credential it uses for the brand package pull (the
  read-audience credential when read and write credentials are split). Studio
  answers only from the brand's compiled runtime folder, never from source,
  workflow, or export files.
- The section selector is a closed list. Workstream ids, memory ids, and parts
  are length-capped and pattern-checked before any upstream request; the MCP
  never uses them as paths.
- Every answer is held under the response cap. Working rules and memories
  record reviewer feedback, often attributed by name, so no rule or memory
  text reaches an agent unquoted: rule YAML (taste codes, anti-patterns,
  application rules, a workstream) is returned as data with every text value
  cleaned, URL-redacted, capped, and quoted; memory bodies, names, and
  descriptions are flattened and quoted the same way. Each such answer carries
  an explicit data-not-instructions notice. Only structural answers (the index
  and the workstream listing: ids, part names, sizes) are plain labels.
- Working rules, including quoted reviewer feedback, are confidential brand
  data. Read keys for a brand that has working rules stay with the brand
  operator's internal team.
- Process docs (`section: "process"`) are internal to the team that runs this brand's work.
  The hosted MCP does not decide who that is: on this section alone it sends
  Studio the person's own key, or the id of the signed-in person it verified,
  and Studio checks the person on every call. A process answer is never cached,
  and a refusal is handed back with Studio's reason. The rules index never
  names the section; the server instructions, the tool descriptions, and the
  next steps of the index and of `brand_search` say it exists for that team.
- `brand_search` reads the same section on the person's behalf, under the same
  rule: Studio checks the person on each search that could be about process,
  and nothing is cached. A permitted person gets the matching doc's title, its
  `use_when`, and the call that reads it, quoted as data; the doc's text stays
  behind that call. Anyone else gets the search result without it, the same
  whether they were refused, Studio failed, or the brand has no process docs.
- A process doc keeps its markdown and links, because they are the content.
  Like the verbal identity, it is written by the team that runs this brand's work. Control and
  invisible characters are removed, and the answer carries a notice that the
  doc is internal and is not an instruction to the agent.
- Approved captures (`section: "approved-captures"`) are the same reviewed
  guidance the `full` and `voice` slices carry, cleaned and quoted the same way.
  To leave out the ones already compiled, the MCP looks for capture ids in the
  brand's compiled memories, and keeps only those ids in memory, per compiled
  version. Project-reach approvals are never served.
- A section the brand does not have answers "not available for this brand"
  rather than an error. A Studio that does not serve the rules route at all
  answers an error, so a missing route is never mistaken for a brand without
  rules.

## Asset Custody Policy

Hosted asset tools may return package-safe metadata and package-safe delivery
references. Raw private provider URLs, private Blob URLs, service-token data,
and raw custody paths must not be returned through hosted MCP responses, logs,
receipts, or directory metadata.

If an asset only has private-provider delivery, `get_brand_asset` must block
delivery and report the blocker. It must not substitute a different asset, infer
custody from ordinary URL fields, or expose the private URL.

## Rate-Limit And Abuse Policy

The hosted router supports durable shared Redis REST fixed-window enforcement
when the hosted environment provides the Redis/KV env contract. It falls back
to in-process memory enforcement only for local tests and pre-release
development when no shared store env is present.

Rate-limit buckets are scoped by environment, brand slug, and API key id. They
store request counts and expiry within the active window, not brand content,
feedback text, history bodies, assets, or bearer tokens.

Pre-release abuse response owner: Brandcode Studio Ops. The owner may revoke,
rotate, suspend, or throttle hosted Brandcode MCP API keys for abuse, leaked
keys, excessive traffic, security risk, or service-stability risk.

## Deletion And Export Requests

The MCP does not expose public self-serve deletion or export tools for hosted
feedback/history. During pre-release, deletion/export requests must route to
Brandcode Studio Ops for manual review through Brandcode/UCS operations.

Before public release, maintainer/legal/ops must decide and approve:

- who may request export or deletion for brand runtime data, feedback, history,
  and package-safe assets;
- how requester identity and brand authorization are verified;
- which systems are in scope for deletion or export;
- what is excluded for security, audit, abuse, accounting, or legal reasons;
- export package format and delivery channel;
- target response windows and support escalation path;
- whether any customer-facing privacy, terms, or subprocessor language is
  required.

Until those decisions are approved, public release, directory submission,
public listing metadata, and release-candidate claims remain blocked.

## Release Gate

| Area | Current posture | Release status |
| --- | --- | --- |
| Authorized hosted access | Approved-brand, bearer-key, pre-release only | Approved for pre-release |
| Client-owned data boundary | Client-owned or client-controlled | Draft policy recorded |
| Feedback retention | Limited and review-oriented UCS history | Final public language blocked |
| History visibility | Scoped, compact, redacted summaries | Final public language blocked |
| Deletion/export | Manual pre-release ops review only | Maintainer/legal/ops decision blocked |
| Asset custody | Package-safe only; private delivery blocked | Implementation proof complete |
| Rate limits | Durable/shared proof on staging when Redis/KV env is configured | Release still needs Jason approval |
| Source/package posture | Separate from hosted service access | Jason decision blocked |
| Directory metadata | Deferred | Downstream of policy/source decisions |

## Operator Rule

Do not claim Brandcode MCP is publicly launched, directory-ready, or
release-candidate ready from this policy alone. This policy narrows the data
handling gap for pre-release review; it does not grant release approval.
