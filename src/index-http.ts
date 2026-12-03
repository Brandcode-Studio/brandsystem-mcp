/**
 * Node HTTP entry for the hosted Brandcode MCP.
 *
 * Reads config from environment (staging/production, UCS base URL, the read
 * and write service tokens) and binds the router to a Node http.Server. Used by:
 *   - `bin/brandcode-mcp.mjs` for local dev
 *   - CI smoke harness
 *
 * Vercel deployments use `api/[slug].ts` instead — it calls the
 * same router directly, no Node server adapter required.
 */
import http from "node:http";
import { Readable } from "node:stream";
import {
  BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV,
  BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV,
  readAllowedHosts,
  readBrandcodeMcpServiceTokens,
  resolveHostedEnvironment,
} from "./hosted/env.js";
import { handleHostedRequest } from "./hosted/router.js";
import type { RouterOptions } from "./hosted/router.js";

type Env = Record<string, string | undefined>;

/**
 * Router options for the local Node entry, read from `env`.
 *
 * Service tokens come from readBrandcodeMcpServiceTokens, the same reader the
 * Vercel entry uses: BRANDCODE_MCP_READ_SERVICE_TOKEN and
 * BRANDCODE_MCP_WRITE_SERVICE_TOKEN, each falling back to the legacy single
 * BRANDCODE_MCP_SERVICE_TOKEN. Throws, naming the audience variables only,
 * when either audience has no token.
 */
export function readLocalHttpOptions(env: Env = process.env): RouterOptions {
  // Local/dev entry: an unset BRANDCODE_MCP_ENV still means staging here
  // (bin/brandcode-mcp.mjs documents that default), but an invalid value or
  // a VERCEL_ENV=production mismatch is refused, same as the Vercel entry.
  const resolved = resolveHostedEnvironment({
    ...env,
    BRANDCODE_MCP_ENV: env.BRANDCODE_MCP_ENV?.trim() || "staging",
  });
  if (!resolved.ok) {
    throw new Error(`Hosted MCP misconfigured: ${resolved.reason}`);
  }
  const tokens = readBrandcodeMcpServiceTokens(env);
  if (!tokens.read || !tokens.write) {
    const missing = [
      !tokens.read ? BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV : null,
      !tokens.write ? BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV : null,
    ].filter(Boolean);
    throw new Error(
      `Hosted MCP needs a service token for each Brandcode Studio audience: set ${missing.join(" and ")}`,
    );
  }
  return {
    environment: resolved.environment,
    ucsBaseUrl: env.UCS_API_BASE_URL ?? "https://www.brandcode.studio",
    // Both audiences are explicit below; this is only the fallback field.
    ucsServiceToken: tokens.write,
    ucsReadServiceToken: tokens.read,
    ucsWriteServiceToken: tokens.write,
    // Local dev serves on localhost; production hostnames are the default
    // only when deployed. Override with BRANDCODE_MCP_ALLOWED_HOSTS.
    allowedHosts: readAllowedHosts(env) ?? [
      `localhost:${env.PORT ?? 3030}`,
      `127.0.0.1:${env.PORT ?? 3030}`,
    ],
  };
}

async function nodeToWebRequest(
  req: http.IncomingMessage,
): Promise<Request> {
  const host = req.headers.host ?? "localhost";
  const protocol = "http";
  const url = new URL(req.url ?? "/", `${protocol}://${host}`);

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }
  // The router's per-IP limiter trusts x-real-ip (Vercel sets it at the
  // edge). Here there is no edge, so overwrite any client-supplied value with
  // the socket peer address and drop x-forwarded-for.
  headers.delete("x-forwarded-for");
  headers.set("x-real-ip", req.socket.remoteAddress ?? "unknown");

  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  const body = hasBody ? (Readable.toWeb(req) as unknown as BodyInit) : null;

  return new Request(url, {
    method,
    headers,
    body,
    // Required by Node's undici when passing a streaming body
    // @ts-expect-error — `duplex` exists on Node's Request polyfill
    duplex: "half",
  });
}

async function writeWebResponse(
  response: Response,
  res: http.ServerResponse,
): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } finally {
    res.end();
  }
}

export function createHttpServer(options: RouterOptions) {
  return http.createServer(async (req, res) => {
    try {
      const webRequest = await nodeToWebRequest(req);
      const webResponse = await handleHostedRequest(webRequest, options);
      await writeWebResponse(webResponse, res);
    } catch (err) {
      console.error(
        `[brandcode-mcp] http adapter error: ${(err as Error)?.message ?? "unknown"}`,
      );
      if (res.headersSent) {
        res.end();
        return;
      }
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      res.end(
        JSON.stringify({
          error: "internal_error",
          message: "The request could not be completed. Retry later.",
        }),
      );
    }
  });
}

export function startServer(options?: RouterOptions): http.Server {
  const resolved = options ?? readLocalHttpOptions();
  const port = Number(process.env.PORT ?? 3030);
  const server = createHttpServer(resolved);
  server.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(
      `brandcode-mcp listening on :${port} (${resolved.environment}, UCS ${resolved.ucsBaseUrl})`,
    );
  });
  return server;
}

// When invoked as a CLI entry — handled by bin/brandcode-mcp.mjs via dynamic import.
