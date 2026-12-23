/**
 * Shared types for the hosted Brandcode MCP surface (S009 G-5b Phase 1).
 */
import type { BrandPackagePayload } from "../connectors/brandcode/types.js";
import type { TasteGuidanceProjection } from "../connectors/brandcode/taste-guidance.js";

export type BrandcodeMcpScope =
  | "read"
  | "check"
  | "feedback"
  | "capture"
  | "review";

export interface BrandcodeMcpAuthInfo {
  /** Full bearer token (redact in logs). */
  token: string;
  /** Per-brand API key id — stable, non-secret identifier. */
  keyId: string;
  /** Scope bundles granted to this key. */
  scopes: BrandcodeMcpScope[];
  /** Brand slugs this key is authorized to access. */
  allowedSlugs: string[];
  /** Environment the key belongs to. Drives URL resolution + token prefix. */
  environment: "staging" | "production";
  /**
   * Who vouched for the key. "ucs": Brandcode Studio's key store validated it,
   * so Studio can resolve it again from the person-key header. "env": a
   * staging key seeded on this server from BRANDCODE_MCP_TEST_KEYS, which
   * Studio has never seen. Absent: an injected validator (tests). Only "ucs"
   * keys are forwarded to Studio as the person's key (studioPersonKey).
   */
  keySource?: "ucs" | "env" | "sign_in";
  /**
   * The signed-in person, when the request came with a sign-in token rather
   * than a Brandcode key (keySource "sign_in"). Their token is never kept:
   * `token` is empty for these requests.
   */
  person?: SignedInPerson;
}

/** A person's role on one brand in Brandcode Studio. */
export type BrandRole =
  | "owner"
  | "admin"
  | "editor"
  | "reviewer"
  | "member"
  | "viewer";

export interface SignedInPerson {
  /** WorkOS user id, the token's subject. */
  userId: string;
  /** The OAuth client that asked for the token (audit only), or null. */
  clientId: string | null;
  /** Their role on this brand, from Brandcode Studio. */
  role: BrandRole;
}

/**
 * Sign-in (OAuth) settings. Absent means sign-in is off and only Brandcode
 * keys are accepted. See src/hosted/sign-in.ts.
 */
export interface SignInOptions {
  /** The sign-in service's issuer, exactly as its tokens carry it, no trailing slash. */
  issuer: string;
  /** This server's public origin, e.g. https://mcp.brandcode.studio, no trailing slash. */
  publicOrigin: string;
  /** Brand slugs where sign-in is on. */
  brands: string[];
  /** Key-set override (tests). Defaults to the issuer's published keys. */
  jwks?: import("jose").JWTVerifyGetKey;
  /** Role lookup override (tests). */
  lookupBrandRole?: (input: {
    ucsBaseUrl: string;
    readServiceToken: string;
    slug: string;
    userId: string;
  }) => Promise<BrandRole | null>;
  /** Role cache override (tests). */
  roleCache?: {
    get(
      slug: string,
      userId: string,
    ): { hit: true; role: BrandRole | null } | { hit: false };
    set(slug: string, userId: string, role: BrandRole | null): void;
  };
}

export interface HostedBrandContext {
  /** Brand slug resolved from the URL path. */
  slug: string;
  /** Validated auth info scoped to this request. */
  auth: BrandcodeMcpAuthInfo;
  /** Lazy getter for the hosted brand package. Cached per-request. */
  loadBrandPackage: () => Promise<BrandPackagePayload | null>;
  /** Lazy approved-only Taste Memory projection. Cached per request. */
  loadTasteGuidance: () => Promise<TasteGuidanceProjection | null>;
  /** Origin UCS API base — typically https://www.brandcode.studio. */
  ucsBaseUrl: string;
  /**
   * Write-audience service token. Send it only on hosted→UCS writes: taste
   * capture, taste review decisions, and history POSTs (feedback, telemetry).
   */
  ucsServiceToken: string;
  /**
   * Read-audience service token. Every hosted→UCS read a tool makes (history
   * GET, any new GET) sends `ucsReadServiceToken ?? ucsServiceToken`; Studio
   * refuses the write token on reads once the tokens are split. Absent means
   * one token serves both audiences.
   */
  ucsReadServiceToken?: string;
  /** Rate-limit posture observed at the hosted HTTP boundary. */
  rateLimit?: HostedRateLimitSnapshot;
}

export interface ToolDispatchMeta {
  /** Monotonic request identifier — passed through to AgentRunRecord. */
  requestId: string;
  /** ms-epoch of request start. */
  startedAt: number;
}

export interface HostedRuntimeOptions {
  /** UCS origin. Defaults to https://www.brandcode.studio. */
  ucsBaseUrl?: string;
  /**
   * Fallback service token for any audience whose dedicated token below is not
   * given. Both entries pass the read and write tokens explicitly
   * (BRANDCODE_MCP_READ_SERVICE_TOKEN and BRANDCODE_MCP_WRITE_SERVICE_TOKEN);
   * the legacy single BRANDCODE_MCP_SERVICE_TOKEN only fills a missing one
   * (see env.ts).
   */
  ucsServiceToken: string;
  /**
   * Read-audience token (UCS BRANDCODE_MCP_READ_SERVICE_TOKEN): brand pull,
   * key validation, history GET, taste guidance, taste review list.
   */
  ucsReadServiceToken?: string;
  /**
   * Write-audience token (UCS BRANDCODE_MCP_WRITE_SERVICE_TOKEN): taste
   * capture, taste review decisions, history POST.
   */
  ucsWriteServiceToken?: string;
  /** Environment. Controls which bearer prefix is accepted (bck_test_ vs bck_live_). */
  environment?: "staging" | "production";
  /** Optional token validator override (tests inject a stub). */
  validateToken?: (token: string) => Promise<BrandcodeMcpAuthInfo | null>;
  /**
   * In-process key-validation cache for the UCS validator path. Defaults to a
   * module-level singleton; tests inject a fresh instance.
   */
  validationCache?: KeyValidationCacheLike;
  /** Optional hosted rate-limit override (tests inject a deterministic store). */
  rateLimit?: HostedRateLimitOptions | false;
  /** Sign-in settings. Absent: Brandcode keys only. */
  signIn?: SignInOptions;
}

/** Minimal interface of the key-validation cache (see auth.ts). */
export interface KeyValidationCacheLike {
  get(token: string): { hit: true; info: BrandcodeMcpAuthInfo | null } | { hit: false };
  set(token: string, info: BrandcodeMcpAuthInfo | null): void;
}

export interface HostedRateLimitOptions {
  /** Enable or disable enforcement. Defaults to enabled. */
  enabled?: boolean;
  /** Maximum authenticated requests per key per brand in each fixed window. */
  maxRequests?: number;
  /** Maximum authenticated requests per key across all brands in each window. */
  globalMaxRequests?: number;
  /** Maximum requests per client IP (pre-auth) in each window. */
  ipMaxRequests?: number;
  /** Fixed-window duration in milliseconds. */
  windowMs?: number;
  /** Deterministic clock for tests. */
  now?: () => number;
  /** Deterministic store override for tests or injected hosted runtime config. */
  store?: HostedRateLimitStore;
  /** Human-readable config source. */
  source?: string;
}

export interface HostedRateLimitStore {
  mode: "in_process" | "durable_shared";
  enforcement: "in_process_fixed_window" | "durable_shared_redis_fixed_window";
  source: string;
  check: (
    input: HostedRateLimitStoreInput,
  ) => Promise<HostedRateLimitStoreResult>;
  /**
   * Optional: count several keys in one store call (results in input order).
   * Stores without it get one `check` per key.
   */
  checkMany?: (
    inputs: HostedRateLimitStoreInput[],
  ) => Promise<HostedRateLimitStoreResult[]>;
  buckets?: Map<string, HostedRateLimitBucket>;
}

export interface HostedRateLimitBucket {
  windowStart: number;
  count: number;
}

export interface HostedRateLimitStoreInput {
  key: string;
  maxRequests: number;
  windowMs: number;
  now: number;
}

export interface HostedRateLimitStoreResult {
  count: number;
  resetAt: number;
}

export interface HostedRateLimitSnapshot {
  status:
    | "active_pre_release_in_process"
    | "active_durable_shared"
    | "degraded_in_process"
    | "unavailable"
    | "disabled";
  enforced: boolean;
  enforcement:
    | "in_process_fixed_window"
    | "durable_shared_redis_fixed_window"
    | "durable_shared_unavailable"
    | "none";
  scope: "per_key_per_brand";
  limit: number | null;
  remaining: number | null;
  window_ms: number | null;
  reset_at: string | null;
  retry_after_seconds: number | null;
  release_gate: "blocked";
  blocker_owner: string;
  required_before_public_release: string;
  source: string;
  /** Per-key budget shared across every brand slug the key can reach. */
  global?: HostedRateLimitWindowSnapshot | null;
}

export interface HostedRateLimitWindowSnapshot {
  scope: "per_key_all_brands" | "per_client_ip";
  limit: number;
  remaining: number;
  window_ms: number;
  reset_at: string;
}
