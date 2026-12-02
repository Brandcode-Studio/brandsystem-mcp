import { describe, expect, it } from "vitest";
import {
  BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV,
  BRANDCODE_MCP_SERVICE_TOKEN_ENV,
  BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV,
  readAllowedHosts,
  readBrandcodeMcpServiceToken,
  readBrandcodeMcpServiceTokens,
  readUcsBaseUrl,
  resolveHostedEnvironment,
} from "../../src/hosted/env.js";

describe("hosted env", () => {
  it("reads the canonical Brandcode MCP service-token env var", () => {
    expect(
      readBrandcodeMcpServiceToken({
        [BRANDCODE_MCP_SERVICE_TOKEN_ENV]: " shared-secret ",
      }),
    ).toBe("shared-secret");
  });

  it("does not accept the legacy UCS_SERVICE_TOKEN name", () => {
    expect(
      readBrandcodeMcpServiceToken({
        UCS_SERVICE_TOKEN: "legacy-secret",
      }),
    ).toBeNull();
  });
});

describe("readBrandcodeMcpServiceTokens", () => {
  it("uses the single token for both audiences when no dedicated token is set", () => {
    expect(
      readBrandcodeMcpServiceTokens({ [BRANDCODE_MCP_SERVICE_TOKEN_ENV]: " one " }),
    ).toEqual({ read: "one", write: "one", dedicatedTokensEqual: false });
  });

  it("prefers each dedicated token and falls back per audience", () => {
    expect(
      readBrandcodeMcpServiceTokens({
        [BRANDCODE_MCP_SERVICE_TOKEN_ENV]: "one",
        [BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV]: "read",
      }),
    ).toEqual({ read: "read", write: "one", dedicatedTokensEqual: false });
    expect(
      readBrandcodeMcpServiceTokens({
        [BRANDCODE_MCP_SERVICE_TOKEN_ENV]: "one",
        [BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV]: "write",
      }),
    ).toEqual({ read: "one", write: "write", dedicatedTokensEqual: false });
    expect(
      readBrandcodeMcpServiceTokens({
        [BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV]: "read",
        [BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV]: "write",
      }),
    ).toEqual({ read: "read", write: "write", dedicatedTokensEqual: false });
  });

  it("treats blank dedicated tokens as unset", () => {
    expect(
      readBrandcodeMcpServiceTokens({
        [BRANDCODE_MCP_SERVICE_TOKEN_ENV]: "one",
        [BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV]: "  ",
        [BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV]: "",
      }),
    ).toEqual({ read: "one", write: "one", dedicatedTokensEqual: false });
  });

  it("reports a missing audience as null", () => {
    expect(
      readBrandcodeMcpServiceTokens({ [BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV]: "read" }),
    ).toEqual({ read: "read", write: null, dedicatedTokensEqual: false });
    expect(readBrandcodeMcpServiceTokens({})).toEqual({
      read: null,
      write: null,
      dedicatedTokensEqual: false,
    });
  });

  it("flags dedicated read and write tokens that hold the same value", () => {
    expect(
      readBrandcodeMcpServiceTokens({
        [BRANDCODE_MCP_READ_SERVICE_TOKEN_ENV]: "same",
        [BRANDCODE_MCP_WRITE_SERVICE_TOKEN_ENV]: " same ",
      }).dedicatedTokensEqual,
    ).toBe(true);
  });
});

describe("resolveHostedEnvironment", () => {
  it("accepts exactly production or staging", () => {
    expect(resolveHostedEnvironment({ BRANDCODE_MCP_ENV: "production" })).toEqual({
      ok: true,
      environment: "production",
    });
    expect(resolveHostedEnvironment({ BRANDCODE_MCP_ENV: " staging " })).toEqual({
      ok: true,
      environment: "staging",
    });
  });

  it("fails closed on unset or unknown values instead of assuming staging", () => {
    expect(resolveHostedEnvironment({}).ok).toBe(false);
    expect(resolveHostedEnvironment({ BRANDCODE_MCP_ENV: "prod" }).ok).toBe(false);
    expect(resolveHostedEnvironment({ BRANDCODE_MCP_ENV: "STAGING" }).ok).toBe(false);
  });

  it("requires production on a Vercel production deployment", () => {
    expect(
      resolveHostedEnvironment({ BRANDCODE_MCP_ENV: "staging", VERCEL_ENV: "production" }).ok,
    ).toBe(false);
    expect(
      resolveHostedEnvironment({ BRANDCODE_MCP_ENV: "production", VERCEL_ENV: "production" }).ok,
    ).toBe(true);
    expect(
      resolveHostedEnvironment({ BRANDCODE_MCP_ENV: "staging", VERCEL_ENV: "preview" }).ok,
    ).toBe(true);
  });
});

describe("readUcsBaseUrl", () => {
  it("defaults to the canonical Brandcode Studio host", () => {
    expect(readUcsBaseUrl({})).toBe("https://www.brandcode.studio");
    expect(readUcsBaseUrl({ UCS_API_BASE_URL: "  " })).toBe(
      "https://www.brandcode.studio",
    );
  });

  it("trims whitespace and trailing slashes", () => {
    expect(readUcsBaseUrl({ UCS_API_BASE_URL: " https://ucs.test// " })).toBe(
      "https://ucs.test",
    );
  });
});

describe("readAllowedHosts", () => {
  it("parses a comma-separated override and ignores blanks", () => {
    expect(
      readAllowedHosts({ BRANDCODE_MCP_ALLOWED_HOSTS: " A.example , b.example,," }),
    ).toEqual(["a.example", "b.example"]);
    expect(readAllowedHosts({})).toBeNull();
    expect(readAllowedHosts({ BRANDCODE_MCP_ALLOWED_HOSTS: " , " })).toBeNull();
  });
});
