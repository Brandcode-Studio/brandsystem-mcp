# Connector sign-in: what Brandcode Studio must provide

**Status:** Contract for the first slice of `specs/brandcode-mcp-connector-oauth-spec.md`. The
hosted server side is built against it. Studio's side is not built yet.
**Date:** 2026-12-04

Sign-in stays off in production until both sides are deployed and the WorkOS settings below are
on. Brandcode keys keep working throughout.

## 1. Role on a brand

`POST /api/brandcode-mcp/people/brand-role`

- **Caller:** the hosted server, with its **read** service credential as the bearer. Studio refuses
  any other caller, including the write credential.
- **Body:** `{ "slug": "cyera", "workosUserId": "user_01…" }`
- **Answer:**
  - `200 { "member": true, "role": "<role>" }`, where `<role>` is one of `owner`, `admin`, `editor`,
    `reviewer`, `member` or `viewer`.
  - `200 { "member": false }` for anyone else, an unknown person or an unknown brand.
- **Where the role comes from:** the person's active membership in the brand's own WorkOS
  organization, the same one Team & Settings manages. The organization in the token is never used.
  Studio maps its WorkOS role slugs onto the six names above:
  - `brand-admin` and `runtime-admin` count as `admin`;
  - `automation` is not a person, so it answers `member: false`.
- **Failures:** any other status, or a body that is not one of the two shapes, is treated as Studio
  failing. The person is not refused for it, and the answer is not cached.
- **Caching:** the hosted server keeps each answer for 30 seconds. Removing someone from the brand
  takes effect within 30 seconds.

## 2. The person the server vouches for

The hosted server may send the header `x-brandcode-mcp-vouched-person: user_01…` instead of
`x-brandcode-mcp-person-key`, never both. It sends it on these calls only:

- taste capture: a POST with the **write** credential;
- the taste review list: a GET with the **read** credential;
- taste review decisions: a POST with the **write** credential;
- internal process docs (the rules route with `section=process`): a GET with the **read**
  credential. `brand_runtime` asks for them by name; `brand_search` asks on its own to put a
  matching doc first, so a refusal there is routine and is not shown to the person.

The server sends this header only after it has verified that person's sign-in token for that exact
brand. Studio must:

1. Accept the header only with the matching hosted service credential. Refuse it with
   `person_key_refused` from anyone else (`person_refused` on process docs).
2. Recheck the person's role on the brand on every call. Capture needs any role. Review needs
   Studio's existing review checks: the reviewer list, domain coverage, self-approval, the text
   precondition and the hourly cap. The vouched user id stands in for the person a review key
   names. Process docs need the person to be marked as part of the team that runs this brand's work.
3. Record the person as the capturer or decider by their WorkOS user id. A vouched capture is a
   verified capture.
4. Treat a malformed value (anything but `user_` and letters and digits) as no person.

Until Studio does this, a capture over sign-in is recorded without a verified capturer, as with an
unknown key, and review decisions over sign-in are refused.

## 3. Sign out everywhere

`/api/auth/admin/revoke-sessions` and "sign out everywhere" also delete the person's WorkOS
authorized applications (their connector grants). Revoking their sign-in sessions alone does not
end a connector's refresh token.

## WorkOS settings (Jason's OK before any change)

Read on 2026-12-05 from the dashboard (Production environment, "Column Five's Project"). Nothing
was changed.

| Setting | Now | Needed |
|---|---|---|
| Dynamic client registration | On | On, as the fallback |
| Client ID metadata documents | On | On |
| MCP resource indicators | `https://c5os-mcp.vercel.app/me` only | **Add `https://mcp.brandcode.studio/*`** |
| Default resource indicator | None | None. Claude and ChatGPT always send the resource. |
| AuthKit domain and issuer | `https://competent-sugar-86.authkit.app` (the default domain) | Use as is |
| Claude's callback | Not a dashboard setting | None. Metadata-document and dynamically registered clients bring their own redirect URIs. |

The issuer's public metadata confirms the rest:

- S256 PKCE;
- `client_id_metadata_document_supported: true` and `none` as a token endpoint auth method, which
  is what Claude needs in order to use metadata documents;
- `authorization_response_iss_parameter_supported: true` (RFC 9207), which lets ChatGPT use its
  generic redirect;
- `offline_access`, so clients get refresh tokens.

**The one change:** add the resource indicator `https://mcp.brandcode.studio/*`.

**Optional:** people signing in see the `competent-sugar-86.authkit.app` address. A custom
domain such as `auth.brandcode.studio` costs $99 a month for all of WorkOS's custom domains. If we
change the domain, the issuer changes with it, so we would update the server setting too.

The same environment already serves another MCP server (`c5os-mcp.vercel.app/me`). Every token is
bound to one resource's audience, so a token for one server never works on the other.

## Hosted server settings

- `BRANDCODE_MCP_SIGN_IN_ISSUER`: `https://competent-sugar-86.authkit.app` (the AuthKit issuer,
  with no trailing slash).
- `BRANDCODE_MCP_SIGN_IN_BRANDS`: `cyera` for the first slice.
- `BRANDCODE_MCP_PUBLIC_ORIGIN`: optional. Production defaults to `https://mcp.brandcode.studio`.
