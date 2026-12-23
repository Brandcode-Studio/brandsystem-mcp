import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkHostedIpRateLimit,
  checkHostedRateLimit,
  clientIpFromHeaders,
  createMemoryRateLimitStore,
  classifyStoreError,
  createRedisRateLimitStore,
  ipBudgetSubject,
} from "../../src/hosted/rate-limit.js";
import type {
  BrandcodeMcpAuthInfo,
  HostedRateLimitStore,
} from "../../src/hosted/types.js";

const REDIS_ENV_VARS = [
  "BRANDCODE_MCP_RATE_LIMIT_REDIS_REST_URL",
  "BRANDCODE_MCP_RATE_LIMIT_REDIS_REST_TOKEN",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "KV_REST_API_URL",
  "KV_REST_API_TOKEN",
];

function auth(
  overrides: Partial<BrandcodeMcpAuthInfo> = {},
): BrandcodeMcpAuthInfo {
  return {
    token: "t",
    keyId: `key-${Math.random().toString(36).slice(2)}`,
    scopes: ["read"],
    allowedSlugs: ["acme", "pendium", "third"],
    environment: "staging",
    ...overrides,
  };
}

/** Client-facing payloads must never name env vars or people. */
function expectNoOpsLeak(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toMatch(/@/);
  expect(text).not.toMatch(/Jason|Lankow/i);
  expect(text).not.toMatch(/BRANDCODE_MCP_|UPSTASH_|KV_REST_/);
}

beforeEach(() => {
  for (const name of REDIS_ENV_VARS) vi.stubEnv(name, "");
  vi.stubEnv("BRANDCODE_MCP_RATE_LIMIT_DISABLED", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("per-key budget across slugs", () => {
  it("caps a key's total requests across every slug it can reach", async () => {
    const store = createMemoryRateLimitStore();
    const key = auth();
    const options = {
      maxRequests: 10,
      globalMaxRequests: 3,
      windowMs: 60_000,
      now: () => 1_800_000_000_000,
      store,
    };
    const results = [];
    for (const slug of ["acme", "pendium", "third", "acme"]) {
      results.push(await checkHostedRateLimit({ slug, auth: key, options }));
    }
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
    const denied = results[3].snapshot;
    expect(denied.global).toMatchObject({
      scope: "per_key_all_brands",
      limit: 3,
      remaining: 0,
    });
    expect(denied.remaining).toBe(0);
    expect(denied.retry_after_seconds).toBe(60);
  });

  it("still enforces the per-slug budget independently", async () => {
    const store = createMemoryRateLimitStore();
    const key = auth();
    const options = {
      maxRequests: 1,
      globalMaxRequests: 100,
      windowMs: 60_000,
      now: () => 1_800_000_000_000,
      store,
    };
    expect((await checkHostedRateLimit({ slug: "acme", auth: key, options })).allowed).toBe(true);
    expect((await checkHostedRateLimit({ slug: "acme", auth: key, options })).allowed).toBe(false);
    expect((await checkHostedRateLimit({ slug: "pendium", auth: key, options })).allowed).toBe(true);
  });
});

describe("production strictness", () => {
  it("fails closed (misconfigured) when no durable Redis store is configured", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await checkHostedRateLimit({
      slug: "acme",
      auth: auth({ environment: "production" }),
    });
    expect(result.allowed).toBe(false);
    expect(result.error).toBe("rate_limit_store_misconfigured");
    expectNoOpsLeak(result.snapshot);
  });

  it("ignores the operator disable flag in production", async () => {
    vi.stubEnv("BRANDCODE_MCP_RATE_LIMIT_DISABLED", "1");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await checkHostedRateLimit({
      slug: "acme",
      auth: auth({ environment: "production" }),
    });
    expect(result.allowed).toBe(false);
    expect(result.error).toBe("rate_limit_store_misconfigured");

    const ip = await checkHostedIpRateLimit({
      ip: "203.0.113.9",
      environment: "production",
    });
    expect(ip.allowed).toBe(false);
    expect(ip.error).toBe("rate_limit_store_misconfigured");
  });

  it("enforces in production with an injected durable store", async () => {
    const result = await checkHostedRateLimit({
      slug: "acme",
      auth: auth({ environment: "production" }),
      options: {
        store: {
          mode: "durable_shared",
          enforcement: "durable_shared_redis_fixed_window",
          source: "test durable",
          check: async (input) => ({ count: 1, resetAt: input.now + input.windowMs }),
        },
      },
    });
    expect(result.allowed).toBe(true);
    expect(result.snapshot.status).toBe("active_durable_shared");
  });

  it("keeps staging workable: memory fallback without Redis, disable flag honored", async () => {
    const memory = await checkHostedRateLimit({ slug: "acme", auth: auth() });
    expect(memory.allowed).toBe(true);
    expect(memory.snapshot.status).toBe("active_pre_release_in_process");

    vi.stubEnv("BRANDCODE_MCP_RATE_LIMIT_DISABLED", "1");
    const disabled = await checkHostedRateLimit({ slug: "acme", auth: auth() });
    expect(disabled.allowed).toBe(true);
    expect(disabled.snapshot.status).toBe("disabled");
  });

  it("never exposes ops owner email or env var names in snapshots", async () => {
    const active = await checkHostedRateLimit({ slug: "acme", auth: auth() });
    expectNoOpsLeak(active.snapshot);
    vi.stubEnv("BRANDCODE_MCP_RATE_LIMIT_DISABLED", "1");
    const disabled = await checkHostedRateLimit({ slug: "acme", auth: auth() });
    expectNoOpsLeak(disabled.snapshot);
  });
});

describe("per-client-IP budget", () => {
  it("allows up to the IP budget, then denies with a retry hint", async () => {
    const store = createMemoryRateLimitStore();
    const options = {
      ipMaxRequests: 2,
      windowMs: 60_000,
      now: () => 1_800_000_000_000,
      store,
    };
    const check = (ip: string) =>
      checkHostedIpRateLimit({ ip, environment: "staging", options });
    expect((await check("198.51.100.1")).allowed).toBe(true);
    expect((await check("198.51.100.1")).allowed).toBe(true);
    const denied = await check("198.51.100.1");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBe(60);
    expect((await check("198.51.100.2")).allowed).toBe(true);
    expect([...store.buckets!.keys()]).toContain(
      "brandcode:mcp:rate-limit-ip:staging:198.51.100.1",
    );
  });
});

describe("durable store failure", () => {
  const T0 = 1_800_000_000_000;

  function failingStore(calls: { count: number }, failUntil = Infinity) {
    let clock = 0;
    const store: HostedRateLimitStore & { setClock(n: number): void } = {
      mode: "durable_shared",
      enforcement: "durable_shared_redis_fixed_window",
      source: "durable shared test store",
      setClock(n: number) {
        clock = n;
      },
      async check(input) {
        calls.count += 1;
        if (clock < failUntil) throw new Error("ERR max requests limit exceeded");
        return { count: 1, resetAt: input.now + input.windowMs };
      },
    };
    return store;
  }

  it("falls back to per-instance limits instead of refusing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const calls = { count: 0 };
    const result = await checkHostedRateLimit({
      slug: "acme",
      auth: auth({ environment: "production" }),
      options: { store: failingStore(calls), now: () => T0 },
    });
    expect(result.allowed).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.degraded).toBe(true);
    expect(result.snapshot).toMatchObject({
      status: "degraded_in_process",
      enforced: true,
      enforcement: "in_process_fixed_window",
    });
    expectNoOpsLeak(result.snapshot);
    expect(JSON.stringify(result.snapshot)).not.toMatch(/max requests limit/);
  });

  it("skips the failed store for a cool-down, then tries it again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const calls = { count: 0 };
    const store = failingStore(calls, T0 + 1);
    let now = T0;
    const options = { store, now: () => now };
    const key = auth({ environment: "production" });

    await checkHostedRateLimit({ slug: "acme", auth: key, options });
    const afterFailure = calls.count;
    expect(afterFailure).toBeGreaterThan(0);

    now = T0 + 29_000;
    store.setClock(now);
    const during = await checkHostedRateLimit({ slug: "acme", auth: key, options });
    expect(calls.count).toBe(afterFailure);
    expect(during.snapshot.status).toBe("degraded_in_process");

    now = T0 + 31_000;
    store.setClock(now);
    const after = await checkHostedRateLimit({ slug: "acme", auth: key, options });
    expect(calls.count).toBeGreaterThan(afterFailure);
    expect(after.degraded).toBeUndefined();
    expect(after.snapshot.status).toBe("active_durable_shared");
  });

  it("logs a failing store at most once a minute", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = failingStore({ count: 0 });
    let now = T0;
    const options = { store, now: () => now };
    const key = auth({ environment: "production" });
    for (const step of [0, 31_000, 62_000]) {
      now = T0 + step;
      await checkHostedRateLimit({ slug: "acme", auth: key, options });
    }
    const storeLogs = errors.mock.calls.filter(([line]) =>
      String(line).includes("durable rate-limit store failed"),
    );
    expect(storeLogs).toHaveLength(2);
  });

  it("refuses when the store rejects its credentials or script", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const message of [
      "WRONGPASS invalid or missing auth token",
      "Unauthorized",
      "ERR Error running script (call to f_x): user_script:3: bad",
      "CROSSSLOT Keys in request don't hash to the same slot",
    ]) {
      const store: HostedRateLimitStore = {
        mode: "durable_shared",
        enforcement: "durable_shared_redis_fixed_window",
        source: "durable shared test store",
        check: async () => {
          throw new Error(message);
        },
      };
      const result = await checkHostedRateLimit({
        slug: "acme",
        auth: auth({ environment: "production" }),
        options: { store, now: () => T0 },
      });
      expect(result.allowed, message).toBe(false);
      expect(result.error, message).toBe("rate_limit_store_misconfigured");
      expectNoOpsLeak(result.snapshot);
    }
  });

  it("treats a full, read-only or over-quota store as temporary, even inside a script", () => {
    for (const message of [
      "OOM command not allowed when used memory > 'maxmemory'. script: 8f1c, on @user_script:3.",
      "READONLY You can't write against a read only replica. script: 8f1c, on @user_script:3.",
      "ERR Error running script (call to f_8f1c): @user_script:3: OOM command not allowed",
      "ERR DB capacity quota exceeded. script: 8f1c, on @user_script:3.",
      "ERR max requests limit exceeded. Limit: 500000, Usage: 500000.",
      "BUSY Redis is busy running a script.",
    ]) {
      expect(classifyStoreError(new Error(message)), message).toBe("unavailable");
    }
    for (const message of [
      "ERR user_script:3: Script attempted to access nonexistent global variable 'foo' script: 8f1c, on @user_script:3.",
      "WRONGPASS invalid or missing auth token",
      "NOSCRIPT No matching script.",
    ]) {
      expect(classifyStoreError(new Error(message)), message).toBe("misconfigured");
    }
  });

  it("classifies quota, network and timeout errors as temporary", () => {
    for (const message of [
      "ERR max requests limit exceeded. Limit: 500000, Usage: 500001",
      "fetch failed",
      "The operation was aborted due to timeout",
      "Exhausted all retries",
    ]) {
      expect(classifyStoreError(new Error(message)), message).toBe("unavailable");
    }
  });

  it("logs no request body (keys) from the store's error", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const store: HostedRateLimitStore = {
      mode: "durable_shared",
      enforcement: "durable_shared_redis_fixed_window",
      source: "durable shared test store",
      check: async () => {
        throw new Error(
          'ERR max requests limit exceeded, command was: ["evalsha","x","2","brandcode:mcp:rate-limit:production:acme:{bck_live_secretpfx}"]',
        );
      },
    };
    await checkHostedRateLimit({
      slug: "acme",
      auth: auth({ environment: "production" }),
      options: { store, now: () => T0 },
    });
    const logged = errors.mock.calls.map(([line]) => String(line)).join("\n");
    expect(logged).toContain("max requests limit exceeded");
    expect(logged).not.toContain("bck_live_secretpfx");
  });

  it("lets one request probe a recovering store while the rest stay on memory", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failing = true;
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store: HostedRateLimitStore = {
      mode: "durable_shared",
      enforcement: "durable_shared_redis_fixed_window",
      source: "durable shared test store",
      check: async (input) => {
        calls += 1;
        if (failing) throw new Error("fetch failed");
        await gate;
        return { count: 1, resetAt: input.now + input.windowMs };
      },
    };
    let now = T0;
    const options = { store, now: () => now };
    const key = auth({ environment: "production" });
    await checkHostedRateLimit({ slug: "acme", auth: key, options });

    failing = false;
    now = T0 + 31_000;
    const callsBefore = calls;
    const probe = checkHostedRateLimit({ slug: "acme", auth: key, options });
    const others = await Promise.all([
      checkHostedRateLimit({ slug: "acme", auth: key, options }),
      checkHostedRateLimit({ slug: "acme", auth: key, options }),
    ]);
    expect(others.map((r) => r.snapshot.status)).toEqual([
      "degraded_in_process",
      "degraded_in_process",
    ]);
    release();
    const probed = await probe;
    expect(probed.snapshot.status).toBe("active_durable_shared");
    // Only the probe reached the store (one call per budget).
    expect(calls - callsBefore).toBe(2);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("durable rate-limit store recovered after 31s"),
    );
  });

  it("keeps the IP budget off the durable store, and still enforces it", async () => {
    const calls = { count: 0 };
    const store = failingStore(calls);
    const check = () =>
      checkHostedIpRateLimit({
        ip: "198.51.100.9",
        environment: "production",
        options: { store, now: () => T0, ipMaxRequests: 2 },
      });
    const first = await check();
    expect(first.allowed).toBe(true);
    expect(first.error).toBeUndefined();
    expect((await check()).allowed).toBe(true);
    const denied = await check();
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBe(60);
    expect(calls.count).toBe(0);
  });
});

describe("Redis store", () => {
  it("counts both per-key budgets in one script call", async () => {
    const evalCalls: Array<{ keys: string[]; args: unknown[] }> = [];
    const store = createRedisRateLimitStore({
      redis: {
        eval: (async (_script: string, keys: string[], args: unknown[]) => {
          evalCalls.push({ keys, args });
          return [3, 59_000, 7, 58_000];
        }) as never,
      },
    });
    const result = await checkHostedRateLimit({
      slug: "acme",
      auth: auth({ keyId: "key-one", environment: "production" }),
      options: { store, now: () => 1_800_000_000_000 },
    });
    expect(evalCalls).toHaveLength(1);
    expect(evalCalls[0].keys).toEqual([
      "brandcode:mcp:rate-limit:production:acme:{key-one}",
      "brandcode:mcp:rate-limit-global:production:{key-one}",
    ]);
    expect(evalCalls[0].args).toEqual(["60000"]);
    expect(result.snapshot.status).toBe("active_durable_shared");
    expect(result.snapshot.remaining).toBe(57);
    expect(result.snapshot.global?.remaining).toBe(113);
  });

  it("refuses on a malformed script result instead of degrading", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const store = createRedisRateLimitStore({
      redis: { eval: (async () => "OK") as never },
    });
    const result = await checkHostedRateLimit({
      slug: "acme",
      auth: auth({ environment: "production" }),
      options: { store, now: () => 1_800_000_000_000 },
    });
    expect(result.allowed).toBe(false);
    expect(result.error).toBe("rate_limit_store_misconfigured");
    expect(result.degraded).toBeUndefined();
  });
});

describe("memory store bounds", () => {
  it("drops finished windows once it holds 10,000 buckets", async () => {
    const store = createMemoryRateLimitStore();
    const t0 = 1_800_000_000_000;
    for (let i = 0; i < 10_000; i += 1) {
      await store.check({ key: `k${i}`, maxRequests: 1, windowMs: 1_000, now: t0 });
    }
    expect(store.buckets!.size).toBe(10_000);
    await store.check({ key: "late", maxRequests: 1, windowMs: 1_000, now: t0 + 1_000 });
    expect(store.buckets!.size).toBe(1);
  });

  it("never drops live counters: new keys go to overflow shards when full", async () => {
    const store = createMemoryRateLimitStore();
    const t0 = 1_800_000_000_000;
    const check = (key: string, now = t0) =>
      store.check({ key, maxRequests: 2, windowMs: 60_000, now });
    await check("attacker");
    await check("attacker");
    for (let i = 0; i < 9_999; i += 1) await check(`flood-${i}`, t0 + 10);
    expect(store.buckets!.size).toBe(10_000);

    // A flood of new keys cannot reset the attacker's live window.
    const third = await check("attacker", t0 + 20);
    expect(third.count).toBe(3);

    // While every window is still live, a new key is counted in its overflow
    // shard, consistently, and never gets a bucket of its own.
    expect((await check("new-a", t0 + 20)).count).toBe(1);
    expect((await check("new-a", t0 + 20)).count).toBe(2);
    expect(store.buckets!.has("new-a")).toBe(false);

    // New keys spread across shards instead of sharing one budget.
    const counts: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      counts.push((await check(`new-${i}`, t0 + 20)).count);
    }
    const overflowBuckets = [...store.buckets!.keys()].filter((k) =>
      k.startsWith("brandcode:mcp:rate-limit-overflow:"),
    );
    expect(overflowBuckets.length).toBeGreaterThan(150);
    expect(Math.max(...counts)).toBeLessThanOrEqual(4);
    expect(store.buckets!.size).toBeLessThanOrEqual(10_000 + 1_024);
  });
});

describe("ipBudgetSubject", () => {
  it("counts IPv4 as is and IPv6 by its /64", () => {
    expect(ipBudgetSubject("198.51.100.7")).toBe("198.51.100.7");
    expect(ipBudgetSubject("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(ipBudgetSubject("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff")).toBe(
      "2001:db8:1:2::/64",
    );
    expect(ipBudgetSubject("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBudgetSubject("::1")).toBe("0:0:0:0::/64");
    expect(ipBudgetSubject("::ffff:198.51.100.7")).toBe("198.51.100.7");
    expect(ipBudgetSubject("unknown")).toBe("unknown");
    expect(ipBudgetSubject("1:2:3")).toBe("1:2:3");
  });

  it("puts every address in one /64 into one IP budget", async () => {
    const store = createMemoryRateLimitStore();
    const options = { ipMaxRequests: 1, windowMs: 60_000, now: () => 1_800_000_000_000, store };
    const check = (ip: string) =>
      checkHostedIpRateLimit({ ip, environment: "staging", options });
    expect((await check("2001:db8:1:2::1")).allowed).toBe(true);
    expect((await check("2001:db8:1:2::2")).allowed).toBe(false);
    expect((await check("2001:db8:1:3::1")).allowed).toBe(true);
  });
});

describe("clientIpFromHeaders", () => {
  it("prefers the platform-set x-real-ip", () => {
    expect(
      clientIpFromHeaders(
        new Headers({ "x-real-ip": "203.0.113.5", "x-forwarded-for": "198.51.100.7" }),
      ),
    ).toBe("203.0.113.5");
  });

  it("falls back to the first x-forwarded-for hop", () => {
    expect(
      clientIpFromHeaders(new Headers({ "x-forwarded-for": "198.51.100.7, 10.0.0.1" })),
    ).toBe("198.51.100.7");
    expect(
      clientIpFromHeaders(new Headers({ "x-forwarded-for": "2001:db8::1" })),
    ).toBe("2001:db8::1");
  });

  it("collapses non-IP values into shared buckets", () => {
    expect(clientIpFromHeaders(new Headers({ "x-real-ip": "attacker-chosen-bucket" }))).toBe("invalid");
    expect(clientIpFromHeaders(new Headers())).toBe("unknown");
  });
});
