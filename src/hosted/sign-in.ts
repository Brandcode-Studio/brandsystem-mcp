/**
 * Sign-in for the hosted Brandcode MCP: OAuth access tokens from the brand's
 * sign-in service (WorkOS AuthKit), so Claude's and ChatGPT's "Add connector"
 * can reach a brand without a Brandcode key.
 *
 * Spec: specs/brandcode-mcp-connector-oauth-spec.md (first slice).
 *
 * Off unless configured. With no issuer, or for a brand not on the sign-in
 * list, the server behaves exactly as before: Brandcode keys only, no
 * discovery document, no WWW-Authenticate header.
 *
 * For a brand on the list:
 *   - GET /.well-known/oauth-protected-resource/{brand} returns the protected
 *     resource document (RFC 9728) naming the sign-in service;
 *   - a 401 carries `WWW-Authenticate: Bearer resource_metadata="…"`;
 *   - a bearer that is not a Brandcode key is checked as a sign-in token:
 *     RS256 signature against the issuer's published keys, exact issuer,
 *     audience equal to this brand's URL (so a token for one brand works on
 *     no other), expiry, and a WorkOS user id as subject;
 *   - the person's role on the brand comes from Brandcode Studio, never from
 *     the token, and maps onto the five Brandcode permissions.
 *
 * The token itself is never stored on the auth info and never sent anywhere:
 * the MCP spec forbids passing it on. Capture and review tell Studio who
 * acted through the vouched-person header instead (see studioVouchedPersonId
 * in auth.ts).
 */
import {
  createRemoteJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JWTVerifyGetKey,
} from "jose";
import { UpstreamError } from "./brand-fetcher.js";
import type {
  BrandcodeMcpAuthInfo,
  BrandcodeMcpScope,
  BrandRole,
  SignInOptions,
} from "./types.js";

export const PROTECTED_RESOURCE_METADATA_PREFIX =
  "/.well-known/oauth-protected-resource/";

/** Studio route that answers "what role does this person have on this brand?". */
export const BRAND_ROLE_ROUTE = "/api/brandcode-mcp/people/brand-role";

export const ROLE_CACHE_TTL_MS = 30_000;
export const ROLE_CACHE_MAX_ENTRIES = 1_000;
/** Allowed clock skew when checking expiry and not-before, in seconds. */
export const SIGN_IN_CLOCK_TOLERANCE_SECONDS = 30;
/** Longest bearer accepted as a sign-in token. Bounds parsing work. */
export const MAX_SIGN_IN_TOKEN_LENGTH = 8_192;

const ROLE_LOOKUP_TIMEOUT_MS = 10_000;
const USER_AGENT = "brandcode-mcp";
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** A WorkOS user id. Anything else as a subject (an agent, a client) is refused. */
const WORKOS_USER_ID = /^user_[0-9A-Za-z]{1,64}$/;
/** client_id is logged for audit only; keep it short and printable. */
const CLIENT_ID_MAX_LENGTH = 256;

const ALL_SCOPES: BrandcodeMcpScope[] = [
  "read",
  "check",
  "feedback",
  "capture",
  "review",
];
const CONTRIBUTOR_SCOPES: BrandcodeMcpScope[] = [
  "read",
  "check",
  "feedback",
  "capture",
];

/**
 * Brand role → Brandcode permissions (Jason, 2026-12-04). Studio still checks
 * every review decision against its reviewer list, so review here is only the
 * door, not the decision. A role not listed gets nothing.
 */
const ROLE_SCOPES: Record<BrandRole, BrandcodeMcpScope[]> = {
  owner: ALL_SCOPES,
  admin: ALL_SCOPES,
  editor: ALL_SCOPES,
  reviewer: ALL_SCOPES,
  member: CONTRIBUTOR_SCOPES,
  viewer: CONTRIBUTOR_SCOPES,
};

export function isBrandRole(value: unknown): value is BrandRole {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(ROLE_SCOPES, value)
  );
}

export function scopesForRole(role: BrandRole): BrandcodeMcpScope[] {
  return [...ROLE_SCOPES[role]];
}

export function signInEnabledFor(
  signIn: SignInOptions | undefined,
  slug: string,
): signIn is SignInOptions {
  return Boolean(signIn && signIn.brands.includes(slug));
}

/** The brand's resource URL: the exact audience its tokens must carry. */
export function resourceUrl(signIn: SignInOptions, slug: string): string {
  return `${signIn.publicOrigin}/${slug}`;
}

export function protectedResourceMetadataUrl(
  signIn: SignInOptions,
  slug: string,
): string {
  return `${signIn.publicOrigin}${PROTECTED_RESOURCE_METADATA_PREFIX}${slug}`;
}

/** RFC 9728 protected resource document for one brand. */
export function protectedResourceMetadata(
  signIn: SignInOptions,
  slug: string,
): Record<string, unknown> {
  return {
    resource: resourceUrl(signIn, slug),
    authorization_servers: [signIn.issuer],
    bearer_methods_supported: ["header"],
    resource_name: "Brandcode",
  };
}

/** `WWW-Authenticate` value for a 401 on a brand with sign-in on. */
export function wwwAuthenticate(
  signIn: SignInOptions,
  slug: string,
  error?: "invalid_token",
): string {
  const parts = [
    `resource_metadata="${protectedResourceMetadataUrl(signIn, slug)}"`,
  ];
  if (error) parts.push(`error="${error}"`);
  return `Bearer ${parts.join(", ")}`;
}

/** True when the bearer has the shape of a signed JWT (and a sane length). */
export function looksLikeSignInToken(token: string): boolean {
  return token.length <= MAX_SIGN_IN_TOKEN_LENGTH && JWT_SHAPE.test(token);
}

const jwksByIssuer = new Map<string, JWTVerifyGetKey>();

function jwksFor(signIn: SignInOptions): JWTVerifyGetKey {
  if (signIn.jwks) return signIn.jwks;
  let jwks = jwksByIssuer.get(signIn.issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${signIn.issuer}/oauth2/jwks`), {
      timeoutDuration: 5_000,
      cooldownDuration: 30_000,
      cacheMaxAge: 10 * 60_000,
    });
    jwksByIssuer.set(signIn.issuer, jwks);
  }
  return jwks;
}

/** Test seam: forget every remote key set. */
export function resetSignInKeySets(): void {
  jwksByIssuer.clear();
}

export interface VerifiedSignIn {
  /** WorkOS user id (the token's subject). */
  userId: string;
  /** The OAuth client that asked for the token, for audit only. */
  clientId: string | null;
}

/**
 * jose errors that are a verdict on the token. Anything else (the key set
 * could not be fetched, timed out, or came back malformed) is the sign-in
 * service failing, not the person's token. A token signed with a key id the
 * key set does not hold is also treated as the service's side: right after a
 * key rotation the set is refetched at most once every 30 seconds, and a 401
 * then would send the person round a sign-in loop. A forged key id gains
 * nothing from a 502.
 */
function isTokenVerdict(err: unknown): boolean {
  return (
    err instanceof joseErrors.JWTExpired ||
    err instanceof joseErrors.JWTClaimValidationFailed ||
    err instanceof joseErrors.JWTInvalid ||
    err instanceof joseErrors.JWSInvalid ||
    err instanceof joseErrors.JWSSignatureVerificationFailed ||
    err instanceof joseErrors.JOSEAlgNotAllowed ||
    err instanceof joseErrors.JOSENotSupported ||
    err instanceof joseErrors.JWKSMultipleMatchingKeys
  );
}

/**
 * Check a sign-in token for one brand. Returns null when the token is not
 * valid for this brand; throws UpstreamError when the sign-in service's keys
 * cannot be read, so the person is not told to sign in again for our fault.
 */
export async function verifySignInToken(
  token: string,
  slug: string,
  signIn: SignInOptions,
): Promise<VerifiedSignIn | null> {
  if (!looksLikeSignInToken(token)) return null;

  let payload: Record<string, unknown>;
  try {
    const result = await jwtVerify(token, jwksFor(signIn), {
      issuer: signIn.issuer,
      audience: resourceUrl(signIn, slug),
      algorithms: ["RS256"],
      clockTolerance: SIGN_IN_CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ["sub", "exp", "iat"],
    });
    payload = result.payload as Record<string, unknown>;
  } catch (err) {
    if (isTokenVerdict(err)) return null;
    throw new UpstreamError(
      502,
      "sign_in_unavailable",
      `sign-in key set unavailable: ${(err as Error)?.name ?? "error"}`,
    );
  }

  const sub = payload.sub;
  if (typeof sub !== "string" || !WORKOS_USER_ID.test(sub)) return null;
  // WorkOS marks tokens minted for an agent identity; only people sign in here.
  if (payload.sub_profile === "ai_agent") return null;

  const rawClientId = payload.client_id;
  const clientId =
    typeof rawClientId === "string" &&
    rawClientId.length > 0 &&
    rawClientId.length <= CLIENT_ID_MAX_LENGTH &&
    /^[\x21-\x7e]+$/.test(rawClientId)
      ? rawClientId
      : null;

  return { userId: sub, clientId };
}

/** Bounded cache of role answers, keyed by brand and person. */
export class BrandRoleCache {
  private readonly entries = new Map<
    string,
    { expiresAt: number; role: BrandRole | null }
  >();

  constructor(
    private readonly opts: {
      ttlMs?: number;
      maxEntries?: number;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private key(slug: string, userId: string): string {
    return `${slug}\n${userId}`;
  }

  get(
    slug: string,
    userId: string,
  ): { hit: true; role: BrandRole | null } | { hit: false } {
    const key = this.key(slug, userId);
    const entry = this.entries.get(key);
    if (!entry) return { hit: false };
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return { hit: false };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { hit: true, role: entry.role };
  }

  set(slug: string, userId: string, role: BrandRole | null): void {
    const key = this.key(slug, userId);
    this.entries.delete(key);
    this.entries.set(key, {
      expiresAt: this.now() + (this.opts.ttlMs ?? ROLE_CACHE_TTL_MS),
      role,
    });
    const max = this.opts.maxEntries ?? ROLE_CACHE_MAX_ENTRIES;
    while (this.entries.size > max) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

const defaultRoleCache = new BrandRoleCache();

/** Test seam: drop every cached role answer in the default cache. */
export function resetDefaultBrandRoleCache(): void {
  defaultRoleCache.clear();
}

/**
 * Ask Brandcode Studio for a person's role on a brand, with the read service
 * credential. Studio answers `{ member: true, role }` or `{ member: false }`.
 * Everything else is Studio failing, never a verdict on the person, and is
 * not cached.
 */
export async function lookupBrandRole(input: {
  ucsBaseUrl: string;
  readServiceToken: string;
  slug: string;
  userId: string;
}): Promise<BrandRole | null> {
  let response: Response;
  try {
    response = await fetch(`${input.ucsBaseUrl}${BRAND_ROLE_ROUTE}`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        authorization: `Bearer ${input.readServiceToken}`,
      },
      body: JSON.stringify({ slug: input.slug, workosUserId: input.userId }),
      // Never carry the service token across a redirect.
      redirect: "error",
      signal: AbortSignal.timeout(ROLE_LOOKUP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new UpstreamError(
      502,
      "ucs_unreachable",
      `brand role lookup failed: ${(err as Error)?.message ?? "unknown"}`,
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new UpstreamError(
      502,
      "ucs_auth",
      `brand role lookup rejected the hosted service token (${response.status})`,
    );
  }
  if (!response.ok) {
    throw new UpstreamError(
      502,
      "ucs_error",
      `brand role lookup returned ${response.status}`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new UpstreamError(502, "ucs_error", "brand role lookup returned non-JSON");
  }
  if (!body || typeof body !== "object") {
    throw new UpstreamError(502, "ucs_error", "brand role lookup returned a malformed body");
  }
  const b = body as Record<string, unknown>;
  if (b.member === false) return null;
  if (b.member === true && isBrandRole(b.role)) return b.role;
  throw new UpstreamError(502, "ucs_error", "brand role lookup returned a malformed body");
}

export type SignInOutcome =
  | { ok: true; info: BrandcodeMcpAuthInfo }
  | { ok: false; reason: "invalid_token" | "not_a_member" };

/**
 * Authorize a sign-in token for one brand: verify it, look up the person's
 * role (cached 30 seconds, so removing someone from the brand cuts them off
 * within 30 seconds whatever tokens they hold), and build the auth info.
 * "invalid_token": the token is not valid for this brand (a 401, so the
 * client offers sign-in again). "not_a_member": a valid person with no role
 * on this brand (a final 403; signing in again would not help).
 */
export async function authorizeSignIn(input: {
  token: string;
  slug: string;
  signIn: SignInOptions;
  environment: "staging" | "production";
  ucsBaseUrl: string;
  readServiceToken: string;
}): Promise<SignInOutcome> {
  const verified = await verifySignInToken(input.token, input.slug, input.signIn);
  if (!verified) return { ok: false, reason: "invalid_token" };

  const cache = input.signIn.roleCache ?? defaultRoleCache;
  let role: BrandRole | null;
  const cached = cache.get(input.slug, verified.userId);
  if (cached.hit) {
    role = cached.role;
  } else {
    const lookup = input.signIn.lookupBrandRole ?? lookupBrandRole;
    role = await lookup({
      ucsBaseUrl: input.ucsBaseUrl,
      readServiceToken: input.readServiceToken,
      slug: input.slug,
      userId: verified.userId,
    });
    cache.set(input.slug, verified.userId, role);
  }
  if (!role) return { ok: false, reason: "not_a_member" };

  const info: BrandcodeMcpAuthInfo = {
    // The sign-in token is deliberately not kept: nothing may forward it.
    token: "",
    keyId: `person:${verified.userId}`,
    scopes: scopesForRole(role),
    allowedSlugs: [input.slug],
    environment: input.environment,
    keySource: "sign_in",
    person: {
      userId: verified.userId,
      clientId: verified.clientId,
      role,
    },
  };
  return { ok: true, info };
}
