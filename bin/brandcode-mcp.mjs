#!/usr/bin/env node
// Local dev entry for the hosted Brandcode MCP.
//
// Reads env (see readLocalHttpOptions in src/index-http.ts):
//   BRANDCODE_MCP_READ_SERVICE_TOKEN  — required, Brandcode Studio's read token
//   BRANDCODE_MCP_WRITE_SERVICE_TOKEN — required, Brandcode Studio's write token
//       (each falls back to the legacy single BRANDCODE_MCP_SERVICE_TOKEN)
//   UCS_API_BASE_URL         — defaults to https://www.brandcode.studio
//   BRANDCODE_MCP_ENV        — "staging" (default) or "production"
//   BRANDCODE_MCP_TEST_KEYS  — staging token allowlist (see src/hosted/auth.ts)
//   PORT                     — defaults to 3030
//
// Usage (from repo root after `npm run build`):
//   node bin/brandcode-mcp.mjs
import { startServer } from "../dist/index-http.js";

startServer();
