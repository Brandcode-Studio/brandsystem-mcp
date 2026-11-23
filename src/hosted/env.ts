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
  /** Write audience: taste capture, intelligence capture, history POST. */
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
