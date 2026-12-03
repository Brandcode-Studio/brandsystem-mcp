import { describe, expect, it } from "vitest";
import { readLocalHttpOptions } from "../../src/index-http.js";

const READ = "read-token-0123456789";
const WRITE = "write-token-0123456789";
const LEGACY = "legacy-token-0123456789";

const BASE = { UCS_API_BASE_URL: "https://ucs.test" };

function refusal(env: Record<string, string | undefined>): string {
  try {
    readLocalHttpOptions(env);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected readLocalHttpOptions to throw");
}

describe("local Node entry service tokens", () => {
  it("accepts the read and write audience pair", () => {
    const options = readLocalHttpOptions({
      ...BASE,
      BRANDCODE_MCP_READ_SERVICE_TOKEN: READ,
      BRANDCODE_MCP_WRITE_SERVICE_TOKEN: WRITE,
    });
    expect(options).toMatchObject({
      environment: "staging",
      ucsBaseUrl: "https://ucs.test",
      ucsReadServiceToken: READ,
      ucsWriteServiceToken: WRITE,
      ucsServiceToken: WRITE,
    });
  });

  it("still accepts the legacy single token for both audiences", () => {
    const options = readLocalHttpOptions({
      ...BASE,
      BRANDCODE_MCP_SERVICE_TOKEN: LEGACY,
    });
    expect(options.ucsReadServiceToken).toBe(LEGACY);
    expect(options.ucsWriteServiceToken).toBe(LEGACY);
  });

  it("prefers a dedicated token over the legacy one for its audience", () => {
    const options = readLocalHttpOptions({
      ...BASE,
      BRANDCODE_MCP_SERVICE_TOKEN: LEGACY,
      BRANDCODE_MCP_READ_SERVICE_TOKEN: READ,
    });
    expect(options.ucsReadServiceToken).toBe(READ);
    expect(options.ucsWriteServiceToken).toBe(LEGACY);
  });

  it("refuses to start when one audience has no token, naming only that variable", () => {
    const message = refusal({
      ...BASE,
      BRANDCODE_MCP_READ_SERVICE_TOKEN: READ,
    });
    expect(message).toContain("BRANDCODE_MCP_WRITE_SERVICE_TOKEN");
    expect(message).not.toContain("BRANDCODE_MCP_READ_SERVICE_TOKEN");
    expect(message).not.toContain("BRANDCODE_MCP_SERVICE_TOKEN");
    expect(message).not.toContain(READ);
  });

  it("names both audience variables, never the legacy one, when no token is set", () => {
    const message = refusal({ ...BASE });
    expect(message).toContain(
      "set BRANDCODE_MCP_READ_SERVICE_TOKEN and BRANDCODE_MCP_WRITE_SERVICE_TOKEN",
    );
    expect(message).not.toContain("BRANDCODE_MCP_SERVICE_TOKEN");
  });

  it("keeps the environment gate: an invalid BRANDCODE_MCP_ENV is refused", () => {
    expect(
      refusal({
        ...BASE,
        BRANDCODE_MCP_ENV: "prod",
        BRANDCODE_MCP_READ_SERVICE_TOKEN: READ,
        BRANDCODE_MCP_WRITE_SERVICE_TOKEN: WRITE,
      }),
    ).toContain("BRANDCODE_MCP_ENV");
  });

  it("serves localhost on the configured port unless hosts are overridden", () => {
    const tokens = {
      BRANDCODE_MCP_READ_SERVICE_TOKEN: READ,
      BRANDCODE_MCP_WRITE_SERVICE_TOKEN: WRITE,
    };
    expect(
      readLocalHttpOptions({ ...BASE, ...tokens, PORT: "4040" }).allowedHosts,
    ).toEqual(["localhost:4040", "127.0.0.1:4040"]);
    expect(
      readLocalHttpOptions({
        ...BASE,
        ...tokens,
        BRANDCODE_MCP_ALLOWED_HOSTS: "dev.acme.test",
      }).allowedHosts,
    ).toEqual(["dev.acme.test"]);
  });
});
