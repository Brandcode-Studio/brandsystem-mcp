/**
 * Deployment entry logic for the hosted Brandcode MCP (Vercel function).
 *
 * Kept out of api/[slug].ts so it is unit-testable with an injected env.
 * Fails closed on misconfiguration: an unset/invalid BRANDCODE_MCP_ENV, a
 * Vercel production deployment not declared as production, or no service
 * token for the read or the write audience all yield a generic 503. The
 * specific reason is logged server-side; client bodies never name env vars.
 *
 * Service tokens: BRANDCODE_MCP_READ_SERVICE_TOKEN and
 * BRANDCODE_MCP_WRITE_SERVICE_TOKEN. Each still falls back to the legacy
 * single BRANDCODE_MCP_SERVICE_TOKEN (see env.ts), but operator hints name
 * only the audience pair: Brandcode Studio checks each audience against its
 * own token, and one shared value cannot match both.
 */
import {
  readAllowedHosts,
  readBrandcodeMcpServiceTokens,
  readSignInOptions,
  readUcsBaseUrl,
  resolveHostedEnvironment,
  BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV,
  BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV,
} from "./env.js";
import { HOSTED_SUPPORT_POINTER } from "./rate-limit.js";
import { PROTECTED_RESOURCE_METADATA_PREFIX } from "./sign-in.js";
import { handleHostedRequest, type RouterOptions } from "./router.js";

type Env = Record<string, string | undefined>;

export function misconfiguredResponse(): Response {
  return new Response(
    JSON.stringify({
      error: "service_misconfigured",
      message: `This Brandcode MCP deployment is not configured correctly. ${HOSTED_SUPPORT_POINTER}.`,
    }),
    {
      status: 503,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    },
  );
}

/**
 * vercel.json rewrites the public root (/) here so uptime probes reach the
 * router's health check. "_health" can never be a brand slug (slugs start
 * with a letter or digit).
 */
export const HEALTH_FUNCTION_PATH = "/api/_health";

/**
 * vercel.json rewrites /.well-known/oauth-protected-resource/{slug} here,
 * with the slug in the `brand` query parameter ("_prm" is never a slug).
 */
export const PROTECTED_RESOURCE_FUNCTION_PATH = "/api/_prm";

/**
 * Vercel rewrites /{slug} to /api/{slug} and / to /api/_health; restore the
 * public shape.
 */
export function publicUrl(originalUrl: string): string {
  const url = new URL(originalUrl);
  if (url.pathname === HEALTH_FUNCTION_PATH) {
    url.pathname = "/";
  } else if (url.pathname === PROTECTED_RESOURCE_FUNCTION_PATH) {
    const brand = url.searchParams.get("brand") ?? "";
    if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(brand)) {
      url.pathname = `${PROTECTED_RESOURCE_METADATA_PREFIX}${brand}`;
      url.searchParams.delete("brand");
    } else {
      // Not a slug: a path the router answers 404 (never a brand).
      url.pathname = "/_prm";
    }
  } else if (url.pathname.startsWith("/api/")) {
    url.pathname = url.pathname.replace(/^\/api/, "") || "/";
  }
  return url.toString();
}

/**
 * Brandcode Studio refuses every service-token call when its read and write
 * tokens are equal, so the same pair here means every UCS call will fail.
 * Logged once when the handler is created (cold start); values never logged.
 */
function warnOnEqualDedicatedTokens(env: Env): void {
  if (!readBrandcodeMcpServiceTokens(env).dedicatedTokensEqual) return;
  console.warn(
    `[brandcode-mcp] ${BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV} and ${BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV} hold the same value. ` +
      "Brandcode Studio refuses a read/write pair with the same value, so every call to it will be rejected. " +
      "Set each to its own audience's token, the read and write values Brandcode Studio expects.",
  );
}

export function createHostedFetchHandler(
  env: Env = process.env,
  overrides: Partial<RouterOptions> = {},
) {
  warnOnEqualDedicatedTokens(env);
  let signInErrorLogged = false;

  return async function fetchHandler(request: Request): Promise<Response> {
    const resolved = resolveHostedEnvironment(env);
    if (!resolved.ok) {
      console.error(`[brandcode-mcp] refusing requests: ${resolved.reason}`);
      return misconfiguredResponse();
    }

    const tokens = readBrandcodeMcpServiceTokens(env);
    if (!tokens.read || !tokens.write) {
      const missing = [
        !tokens.read ? BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV : null,
        !tokens.write ? BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV : null,
      ].filter(Boolean);
      console.error(
        `[brandcode-mcp] refusing requests: no service token for ${missing.join(" or ")} (set ${BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV} and ${BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV}, one token per audience)`,
      );
      return misconfiguredResponse();
    }

    const signIn = readSignInOptions(env, resolved.environment);
    if (signIn.error && !signInErrorLogged) {
      // Sign-in stays off; Brandcode keys keep working. Logged once per
      // instance, never returned.
      signInErrorLogged = true;
      console.error(`[brandcode-mcp] sign-in disabled: ${signIn.error}`);
    }

    const rewritten = new Request(publicUrl(request.url), request);
    return handleHostedRequest(rewritten, {
      environment: resolved.environment,
      ucsBaseUrl: readUcsBaseUrl(env),
      // Both audiences are explicit below; this is only the fallback field.
      ucsServiceToken: tokens.write,
      ucsReadServiceToken: tokens.read,
      ucsWriteServiceToken: tokens.write,
      allowedHosts: readAllowedHosts(env) ?? undefined,
      ...(signIn.options ? { signIn: signIn.options } : {}),
      ...overrides,
    });
  };
}
