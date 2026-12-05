# One click in Claude and ChatGPT: sign-in for the hosted Brandcode MCP

**Status:** Draft spec. No auth code lands with it. Every auth change gets a read-only security
review before it ships, and the production server is deployed by hand.
**Date:** 2026-12-04. **Bet:** 2 of 3, Dec 7 to Jan 16.
**Done when:** a brand lead adds Brandcode to Claude in under five minutes without our help, and a
teammate makes something with it.

## Decisions (Jason, 2026-12-04)

1. **Sign-in service:** WorkOS AuthKit.
2. **Roles:** everyone on the brand can read, check, give feedback and capture. Reviewers and
   above can also review.
3. **Who acted:** the server vouches for the verified person to Studio, and Studio rechecks the
   person's role.
4. **Old keys:** both work during the move. Each person's key is revoked once they connect by
   sign-in.
5. **ChatGPT:** the same build, tested once the Claude test passes. It does not block the bet.
6. **Phase 2 plugin:** one fixed plugin, imported once, that applies whatever batch is staged in
   the file.

## 1. How the server lets people in today

Every request to `mcp.brandcode.studio/{brand}` must carry a Brandcode key as a bearer token.
Nothing else gets in.

- **Keys.** Studio issues each key for one or more brands, with any of five permissions: read,
  check, feedback, capture and review. Each tool needs exactly one, and none includes another.
- **Checking a key.** The server asks Studio about each key. It remembers a good answer for 30
  seconds and a bad one for 60, so a revoked key stops working within 30 seconds.
- **Two server credentials.** The server reads from Studio with one credential and writes with
  another. Writes are feedback, capture, review and the call log.
- **Review keys belong to a person.** A review key belongs to one named person and one brand, and
  lasts at most 90 days. For capture and review, the server forwards the person's key to Studio.
  Studio uses it to record who captured something, and to check the reviewer list before a
  decision.
- **Limits.** The server allows 300 requests a minute per IP address before it checks the key.
  After the check, it allows 60 a minute per key per brand and 120 a minute per key across brands.
  In production, if the store that keeps these counts is down, the server refuses requests rather
  than letting them through.
- **Audit.** Every tool call is logged to Studio with the key's id, the tool, the outcome and the
  time.

**The gap.** There is no sign-in. A refused request does not say where to sign in, there is no
discovery document, and nobody can get a key without one of us.

## 2. What Claude's and ChatGPT's connectors require

Checked on 2026-12-04 against these sources:

- the MCP authorization spec, revision 2026-07-28;
- Claude's connector authentication docs;
- OpenAI's Apps SDK auth guide and Help Center;
- WorkOS's AuthKit MCP docs.

- **Discovery.**
  - The server publishes a document at `/.well-known/oauth-protected-resource/{brand}`. It names
    the sign-in service, and its `resource` must equal `https://mcp.brandcode.studio/{brand}`
    exactly.
  - A request with no token gets a 401 with a `WWW-Authenticate` header pointing to that document.
  - Claude starts sign-in only on a 401, and uses only the first sign-in service listed.
- **The sign-in service.** Its OAuth metadata must give an `issuer` that matches exactly. It must
  support PKCE with S256 and the `resource` parameter, issue tokens whose audience is the brand
  URL, and rotate refresh tokens.
- **Client registration.**
  - The current spec prefers client metadata documents: Claude and ChatGPT identify themselves by
    a URL, so nothing is registered in advance. Both apps use them when the sign-in service
    advertises them.
  - The spec deprecated dynamic registration in July 2026. It still works as a fallback.
- **Scopes.** A 403 `insufficient_scope` makes the client ask the person to sign in again with
  more. Claude treats any other 403 as final.
- **Callbacks.** Claude web, desktop and mobile use `https://claude.ai/api/mcp/auth_callback`, and
  Claude Code uses localhost. ChatGPT shows each connector's own callback at setup.
- **Who can add a connector.**
  - **Claude.** On personal plans, anyone can (Free allows one custom connector). On Team, only
    Owners can, and members then sign in themselves. On Enterprise, anyone whose role can manage
    connectors.
  - **ChatGPT.** Write tools need a Business or Enterprise workspace, where an admin adds the
    connector, and work on the web only. Pro gets read-only connectors. ChatGPT asks before any
    tool that is not marked read-only.
- **Tokens.** The server must check each token's audience. It must never pass a person's token on
  to another service, Studio included.

## 3. Proposed design

**Sign-in service: WorkOS AuthKit.** Studio already signs people in with WorkOS. Each brand is a
WorkOS organization with roles from owner to viewer. AuthKit can be the MCP sign-in service. It
supports client metadata documents (a dashboard switch), dynamic registration and PKCE. It accepts a
wildcard resource, `https://mcp.brandcode.studio/*`, and stamps each token with the exact brand URL.
It is free up to a million active users a month. People sign in with their Studio account.

Two limits shape the design:

- **Tokens say who, not what.** AuthKit gives Claude and ChatGPT only the standard sign-in scopes,
  so a token carries no Brandcode permissions.
- **Signing out is not disconnecting.** Revoking a person's sign-in sessions does not end their
  connector authorizations.

**From signed-in person to brand role.**

1. **Check the token:** its signature, issuer, expiry, and an audience equal to this brand's URL. A
   token for `/cyera` works nowhere else.
2. **Look up the role.** The server asks Studio, with its read credential, for this person's role
   on the brand. It does not trust the organization written in the token. It remembers the answer
   for 30 seconds, as it does for a key.
3. **Map the role to permissions.**
   - Owner, admin, editor and reviewer get all five. Studio still checks each review decision as it
     does today.
   - Member and viewer get read, check, feedback and capture.
   - Anyone else is refused.
4. **Refuse the same way.** A tool the role does not cover returns today's structured refusal. We
   skip the sign-in-again flow, because AuthKit cannot grant more anyway.

**Capture and review: the server vouches.** On the sign-in path, the server tells Studio, with its
write credential, which verified person acted. Studio rechecks that person's role and reviewer
standing before it records anything. This replaces forwarding a key. It widens what the write
credential can claim, so it is the security review's main question.

**Existing keys.** The server accepts both kinds of credential. A Brandcode key is checked exactly
as today, and anything else is treated as a sign-in token. Cyera's keys in Claude Code keep
working. Each person's key is revoked once they connect by sign-in.

**Audit and revocation, per person.**

- Each call logs the person's WorkOS id (in place of a key id), the client, the tool and the
  outcome.
- **Removing someone from the brand** in Studio's Team & Settings cuts them off within 30
  seconds, whatever tokens they hold.
- **Disconnecting someone** deletes their WorkOS authorization, which ends the refresh token. An
  access token lives at most 5 minutes, and the role check covers that window.
- Studio's "sign out everywhere" gains the disconnect step.

**Spend limits.** The hosted tools call no AI model. Model cost lands on each person's own Claude
or ChatGPT plan, so what Brandcode pays for is requests.

- The per-key limits become per-person limits at the same numbers.
- The pre-check limit per IP address stays.
- A per-brand daily ceiling is logged, not enforced, until we see real use.

## 4. What the connector returns

The same ten hosted tools as today, for one brand:

- the brand's rules and runtime;
- search;
- asset list and details;
- check against the brand;
- status and history;
- feedback;
- taste capture;
- taste review: list, then approve, defer or reject one named item.

The read tools get read-only marks, so ChatGPT does not ask before each one. Capture, review and
feedback stay marked as writes.

**Gap:** the asset tools return details and a safe package link, not the file. In the chat apps,
people will want the logo itself. Returning the file, or a short-lived link to it, is a follow-up.

## 5. Phase 2: the batch builder, from the Claude app

Phase 2 starts after phase 1 is live, and it does not block the bet. The goal is that a Cyera
teammate makes a Figma batch of social graphics from the Claude app, with no repo and no Claude
Code.

- **On the hosted server:**
  - a write tool that takes the copy snapshot and the cloned frame ids, and returns a checked batch
    (limits, line breaks, highlights, widows);
  - a read tool that returns the code Claude runs over the Figma connector to stage that batch in
    the file;
  - Studio keeps the batch record, the copy snapshot and the run log in place of the repo.
- **The plugin** is kept only for setting type in Cyera's licensed fonts, which the Figma connector
  cannot do. One fixed plugin with no network access applies whatever batch is staged in the file.
  It is imported once and never rebuilt. Jason's library plugin already works this way; teammates
  just cannot open it.
- **The skill.** The `cyera-social-batch` procedure ships as a skill with the connector:
  1. Claude reads the copy through Google Drive.
  2. It clones the approved frames through Figma.
  3. Brandcode builds and stages the batch.
  4. The teammate presses Apply.
  5. Claude reads the frames back and records the run.

  Setup shrinks to the fonts, the plugin and three connectors: Brandcode, Figma and Google Drive.
- **Rough size:** about two weeks, after phase 1.

## 6. The smallest first slice

**Scope.** Sign-in for Claude only, on the Cyera brand only, with all ten tools. Keys keep working
beside it. The slice touches three places:

- **This server:**
  - the discovery document and the 401 header;
  - the token checks;
  - the role lookup;
  - capture and review that vouch for the person;
  - per-person limits and audit fields;
  - read-only marks on the read tools.
- **Studio:**
  - a role-on-brand lookup;
  - accepting a vouched person on capture and review;
  - the disconnect step in "sign out everywhere".
- **WorkOS settings:**
  - turn on client metadata documents and dynamic registration;
  - add the wildcard resource;
  - allow Claude's callback.

**Test plan.**

1. **Unit tests.**
   - These are refused: a token for another brand, an expired token, a token with the wrong
     issuer, and a person with no role.
   - Keys behave exactly as before.
   - No path forwards a sign-in token to Studio.
   - A removed member is refused within 30 seconds.
2. **Read-only security review** of both diffs, before any deploy.
3. **Jason, on a personal Claude plan.** He adds `mcp.brandcode.studio/cyera` as a custom
   connector, signs in, reads the rules, captures one note and reviews it.
4. **A Cyera teammate, unaided and timed.**
   - They add the connector and sign in in under five minutes.
   - They make one post with it.
   - A Cyera reviewer approves one capture from Claude.
5. **Revocation.** Remove a test account from the brand and confirm it is refused within a minute.
   Then disconnect it and confirm the refresh fails.
6. **ChatGPT.** Repeat steps 3 and 5 in a Business workspace.

**Rough size.**

- Four to six working days across this repo and Studio.
- One to two days for the review and fixes.
- One manual deploy on each side, Studio first.

## 7. Risks and open questions

- **Who adds the connector at Cyera.** On Claude Team or Enterprise, only an Owner can add it for
  everyone, and their brand lead may not be one. We need to know Cyera's plan before we promise
  five minutes.
- **The server vouching for people.** This is safe only if the write credential stays on the
  server and Studio rechecks the role every time.
- **People on many brands.** Column Five staff belong to many brands. The role lookup is per brand,
  but AuthKit may ask them to pick an organization at sign-in. Check what it shows.
- **Refresh tokens never expire on their own.** Removing someone from the brand is the real
  off-switch, so "sign out everywhere" must also disconnect.
- **The spec moved in July 2026.** Turn on client metadata documents first, and keep dynamic
  registration as the fallback.
- **The file itself.** Getting the actual file in the chat apps (section 4) may be the first thing
  people ask for.
- **Out of scope:** pricing, self-serve brand creation and connector directory listings.
