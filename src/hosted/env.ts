export const BRANDCODE_MCP_SERVICE_TOKEN_ENV = "BRANDCODE_MCP_SERVICE_TOKEN";
export const BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV =
  "BRANDCODE_MCP_READ_SERVICE_TOKEN";
export const BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV =
  "BRANDCODE_MCP_WRITE_SERVICE_TOKEN";
export const BRANDCODE_MCP_ENV_ENV = "BRANDCODE_MCP_ENV";
export const BRANDCODE_MCP_ALLOWED_HOSTS_ENV = "BRANDCODE_MCP_ALLOWED_HOSTS";

type Env = Record<string, string | undefined>;

export type HostedEnvironment = "staging" | "production";

function readTrimmed(env: Env, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

/** The single (legacy) service token shared by every hosted→UCS call. */
export function readBrandcodeMcpServiceToken(
  env: Env = process.env,
): string | null {
  return readTrimmed(env, BRANDCODE_MCP_SERVICE_TOKEN_ENV);
}

export interface BrandcodeMcpServiceTokens {
  /** Read audience: brand pull, key validation, history GET, taste guidance. */
  read: string | null;
  /** Write audience: taste capture, history POST. */
  write: string | null;
  /**
   * Both dedicated variables are set to the same value. Brandcode Studio
   * refuses every service-token call in that case, so the entry warns.
   */
  dedicatedTokensEqual: boolean;
}

/**
 * Per-audience service tokens for hosted→UCS calls. Each audience reads its
 * own variable and falls back to BRANDCODE_MCP_SERVICE_TOKEN, so a deployment
 * with only the single token behaves exactly as before the split.
 */
export function readBrandcodeMcpServiceTokens(
  env: Env = process.env,
): BrandcodeMcpServiceTokens {
  const legacy = readBrandcodeMcpServiceToken(env);
  const read = readTrimmed(env, BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV);
  const write = readTrimmed(env, BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV);
  return {
    read: read ?? legacy,
    write: write ?? legacy,
    dedicatedTokensEqual: read !== null && write !== null && read === write,
  };
}

export type HostedEnvironmentResolution =
  | { ok: true; environment: HostedEnvironment }
  | { ok: false; reason: string };

/**
 * Resolve the hosted environment, failing closed.
 *
 * BRANDCODE_MCP_ENV must be exactly "production" or "staging" — staging
 * accepts `bck_test_` keys and env-seeded test keys, so it is never inferred
 * from an unset or misspelled value. A Vercel production deployment
 * (VERCEL_ENV=production) must also declare BRANDCODE_MCP_ENV=production.
 *
 * `reason` names env vars and is for server-side logs only — never return it
 * in a client-facing body.
 */
export function resolveHostedEnvironment(
  env: Env = process.env,
): HostedEnvironmentResolution {
  const raw = env[BRANDCODE_MCP_ENV_ENV]?.trim();
  if (raw !== "production" && raw !== "staging") {
    return {
      ok: false,
      reason: `${BRANDCODE_MCP_ENV_ENV} must be explicitly "production" or "staging" (got ${raw ? JSON.stringify(raw.slice(0, 32)) : "unset"})`,
    };
  }
  if (env.VERCEL_ENV === "production" && raw !== "production") {
    return {
      ok: false,
      reason: `VERCEL_ENV=production requires ${BRANDCODE_MCP_ENV_ENV}=production (got "${raw}")`,
    };
  }
  return { ok: true, environment: raw };
}

export const UCS_API_BASE_URL_ENV = "UCS_API_BASE_URL";
export const DEFAULT_UCS_API_BASE_URL = "https://www.brandcode.studio";

/**
 * Brandcode Studio origin for hosted→UCS calls. Blank falls back to the
 * default; trailing slashes are dropped so route paths join cleanly. Use the
 * canonical host: every token-carrying call refuses to follow a redirect, and
 * the apex host redirects to www.
 */
export function readUcsBaseUrl(env: Env = process.env): string {
  const raw = env[UCS_API_BASE_URL_ENV]?.trim().replace(/\/+$/, "");
  return raw ? raw : DEFAULT_UCS_API_BASE_URL;
}

/**
 * Optional Host allowlist override (comma-separated hostnames, e.g. for a
 * preview deployment). Returns null when unset so the router falls back to
 * its per-environment defaults.
 */
export function readAllowedHosts(env: Env = process.env): string[] | null {
  const raw = env[BRANDCODE_MCP_ALLOWED_HOSTS_ENV];
  if (!raw) return null;
  const hosts = raw
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  return hosts.length > 0 ? hosts : null;
}

export const BRANDCODE_MCP_SIGN_IN_ISSUER_ENV = "BRANDCODE_MCP_SIGN_IN_ISSUER";
export const BRANDCODE_MCP_SIGN_IN_BRANDS_ENV = "BRANDCODE_MCP_SIGN_IN_BRANDS";
export const BRANDCODE_MCP_PUBLIC_ORIGIN_ENV = "BRANDCODE_MCP_PUBLIC_ORIGIN";

/** Public origin per environment when BRANDCODE_MCP_PUBLIC_ORIGIN is unset. */
const DEFAULT_PUBLIC_HOST: Partial<Record<HostedEnvironment, string>> = {
  production: "mcp.brandcode.studio",
};

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** An https origin (or https origin plus path for the issuer), no trailing slash. */
function readHttpsUrl(raw: string | undefined, allowPath: boolean): string | null {
  const value = raw?.trim().replace(/\/+$/, "");
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (!allowPath && url.pathname !== "/") return null;
  return value;
}

/**
 * Sign-in settings, or none. Sign-in is on only when the issuer and at least
 * one brand are set and valid; anything set but invalid turns it off and is
 * reported in `error` (for server logs only), so keys keep working.
 *
 *   BRANDCODE_MCP_SIGN_IN_ISSUER  the sign-in service's issuer (https)
 *   BRANDCODE_MCP_SIGN_IN_BRANDS  comma-separated brand slugs
 *   BRANDCODE_MCP_PUBLIC_ORIGIN   this server's origin (default in production:
 *                                 the production host)
 */
export function readSignInOptions(
  env: Env,
  environment: HostedEnvironment,
): {
  options: { issuer: string; publicOrigin: string; brands: string[] } | null;
  error: string | null;
} {
  const rawIssuer = env[BRANDCODE_MCP_SIGN_IN_ISSUER_ENV]?.trim();
  const rawBrands = env[BRANDCODE_MCP_SIGN_IN_BRANDS_ENV]?.trim();
  if (!rawIssuer && !rawBrands) return { options: null, error: null };

  const issuer = readHttpsUrl(rawIssuer, true);
  if (!issuer) {
    return {
      options: null,
      error: `${BRANDCODE_MCP_SIGN_IN_ISSUER_ENV} must be an https URL`,
    };
  }
  const brands = (rawBrands ?? "")
    .split(",")
    .map((brand) => brand.trim())
    .filter(Boolean);
  if (brands.length === 0 || !brands.every((brand) => SLUG_PATTERN.test(brand))) {
    return {
      options: null,
      error: `${BRANDCODE_MCP_SIGN_IN_BRANDS_ENV} must list brand slugs, comma-separated`,
    };
  }
  // Brandcode Studio accepts the role lookup and the vouched person only with
  // the read and write audience tokens, never the legacy single token, so
  // sign-in stays off rather than failing every request.
  if (
    !readTrimmed(env, BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV) ||
    !readTrimmed(env, BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV)
  ) {
    return {
      options: null,
      error: `sign-in needs ${BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV} and ${BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV}; Brandcode Studio refuses the legacy single token for it`,
    };
  }
  const explicitOrigin = env[BRANDCODE_MCP_PUBLIC_ORIGIN_ENV];
  const defaultHost = DEFAULT_PUBLIC_HOST[environment];
  const publicOrigin = explicitOrigin?.trim()
    ? readHttpsUrl(explicitOrigin, false)
    : defaultHost
      ? `https://${defaultHost}`
      : null;
  if (!publicOrigin) {
    return {
      options: null,
      error: `${BRANDCODE_MCP_PUBLIC_ORIGIN_ENV} must be an https origin (it has no default in ${environment})`,
    };
  }
  // A token's audience is this origin plus the brand. Outside production the
  // production origin would accept production tokens, so it is refused.
  const productionOrigin = DEFAULT_PUBLIC_HOST.production
    ? `https://${DEFAULT_PUBLIC_HOST.production}`
    : null;
  if (environment !== "production" && publicOrigin === productionOrigin) {
    return {
      options: null,
      error: `${BRANDCODE_MCP_PUBLIC_ORIGIN_ENV} must not be the production origin outside production`,
    };
  }
  return {
    options: { issuer, publicOrigin, brands: [...new Set(brands)] },
    error: null,
  };
}
