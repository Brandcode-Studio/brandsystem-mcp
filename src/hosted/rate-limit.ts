/**
 * Hosted Brandcode MCP rate limiting.
 *
 * Three fixed-window budgets:
 *
 *   1. Per client IP, checked BEFORE key validation so unauthenticated
 *      callers cannot turn the hosted MCP into a UCS validation amplifier.
 *      Always per-instance memory: a coarse abuse guard does not need a shared
 *      count, and unauthenticated traffic (scanners included) must never
 *      spend shared-store commands.
 *   2. Per key per brand slug (the original budget).
 *   3. Per key across all brand slugs, so a key bound to N slugs does not get
 *      N times the budget.
 *
 * Budgets 2 and 3 share one durable store (Upstash Redis in deployed
 * environments, per-instance memory only in staging/dev without Redis) and
 * are checked together in one store call.
 *
 * Production refuses to run without Redis configuration (503) and ignores the
 * operator disable flag. When a configured durable store fails temporarily
 * (outage, quota, timeout), budgets 2 and 3 fall back to per-instance memory
 * for a short cool-down instead of refusing every request, one request at a
 * time probes it again, and failure and recovery are logged. A store that
 * rejects our credentials or script refuses (503), like a missing one. Client-facing snapshots never name env vars or people;
 * configuration detail is logged server-side only.
 */
import { Redis } from "@upstash/redis";
import type {
  BrandcodeMcpAuthInfo,
  HostedRateLimitOptions,
  HostedRateLimitSnapshot,
  HostedRateLimitStore,
  HostedRateLimitStoreInput,
  HostedRateLimitStoreResult,
  HostedRateLimitWindowSnapshot,
} from "./types.js";

type HostedEnvironment = "staging" | "production";

const DEFAULT_MAX_REQUESTS = 60;
const DEFAULT_GLOBAL_MAX_REQUESTS = 120;
const DEFAULT_IP_MAX_REQUESTS = 300;
const DEFAULT_WINDOW_MS = 60_000;
const MAX_REQUESTS_ENV = "BRANDCODE_MCP_RATE_LIMIT_REQUESTS_PER_WINDOW";
const GLOBAL_MAX_REQUESTS_ENV =
  "BRANDCODE_MCP_RATE_LIMIT_GLOBAL_REQUESTS_PER_WINDOW";
const IP_MAX_REQUESTS_ENV = "BRANDCODE_MCP_RATE_LIMIT_IP_REQUESTS_PER_WINDOW";
const WINDOW_SECONDS_ENV = "BRANDCODE_MCP_RATE_LIMIT_WINDOW_SECONDS";
const DISABLED_ENV = "BRANDCODE_MCP_RATE_LIMIT_DISABLED";
const REDIS_URL_ENV = "BRANDCODE_MCP_RATE_LIMIT_REDIS_REST_URL";
const REDIS_TOKEN_ENV = "BRANDCODE_MCP_RATE_LIMIT_REDIS_REST_TOKEN";
const UPSTASH_URL_ENV = "UPSTASH_REDIS_REST_URL";
const UPSTASH_TOKEN_ENV = "UPSTASH_REDIS_REST_TOKEN";
const KV_URL_ENV = "KV_REST_API_URL";
const KV_TOKEN_ENV = "KV_REST_API_TOKEN";

/** Client-facing support pointer. Never a person's name or email. */
export const HOSTED_SUPPORT_POINTER = "Contact your Brandcode admin";
const OPS_OWNER = "Brandcode Studio Ops";

/**
 * Fixed-window counter for every key in KEYS (all with the window in
 * ARGV[1]), in one round trip. Returns { count1, ttl1, count2, ttl2, ... }.
 */
const REDIS_FIXED_WINDOW_SCRIPT = `
local out = {}
for i, key in ipairs(KEYS) do
  local current = redis.call("INCR", key)
  if current == 1 then
    redis.call("PEXPIRE", key, ARGV[1])
  end
  local ttl = redis.call("PTTL", key)
  if ttl < 0 then
    redis.call("PEXPIRE", key, ARGV[1])
    ttl = tonumber(ARGV[1])
  end
  out[#out + 1] = current
  out[#out + 1] = ttl
end
return out
`;

/** One deadline for a durable store call, retries included. */
const DURABLE_STORE_TIMEOUT_MS = 1_000;
/** How long a failed durable store is skipped before it is tried again. */
const DURABLE_STORE_COOLDOWN_MS = 30_000;
/** At most one loud log line per failing store in this window. */
const DURABLE_STORE_LOG_INTERVAL_MS = 60_000;
/** Per-instance memory stores drop expired windows past this many buckets. */
const MEMORY_STORE_MAX_BUCKETS = 10_000;
/** A full memory store scans for finished windows at most this often. */
const MEMORY_STORE_PRUNE_INTERVAL_MS = 1_000;
/**
 * While a memory store is full of live windows, new keys are counted in one
 * of this many overflow shards (by hash of the key), so filling the store
 * cannot put every new client into a single shared budget.
 */
const MEMORY_STORE_OVERFLOW_SHARDS = 1_024;

function overflowKey(key: string): string {
  // FNV-1a: stable, cheap, spreads keys evenly across shards.
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const shard = (hash >>> 0) % MEMORY_STORE_OVERFLOW_SHARDS;
  return `brandcode:mcp:rate-limit-overflow:${shard}`;
}

export type HostedRateLimitError =
  | "rate_limit_store_unavailable"
  | "rate_limit_store_misconfigured";

export interface HostedRateLimitResult {
  allowed: boolean;
  snapshot: HostedRateLimitSnapshot;
  error?: HostedRateLimitError;
  /** True when a failing durable store was replaced by per-instance memory. */
  degraded?: boolean;
}

interface ResolvedRateLimitOptions {
  enabled: boolean;
  maxRequests: number;
  globalMaxRequests: number;
  ipMaxRequests: number;
  windowMs: number;
  now: () => number;
  /** null = production with no durable store configured (fail closed). */
  store: HostedRateLimitStore | null;
  source: string;
}

let defaultMemoryStore: HostedRateLimitStore | null = null;
let defaultRedisStore: HostedRateLimitStore | null = null;

/**
 * Per-durable-store companions, keyed by the store object so an injected
 * store (tests, embedded callers) never shares state with another one.
 */
const ipMemoryStores = new WeakMap<HostedRateLimitStore, HostedRateLimitStore>();
const fallbackMemoryStores = new WeakMap<
  HostedRateLimitStore,
  HostedRateLimitStore
>();
interface DurableStoreHealth {
  /** Set while the store is failing: no new probe before this time. */
  retryAt: number | null;
  /** Start of the current failure streak, for the recovery log. */
  failingSince: number | null;
  /** One request probes a failing store; the rest stay on memory meanwhile. */
  probeInFlight: boolean;
  lastLogAt: number | null;
}
const durableHealth = new WeakMap<HostedRateLimitStore, DurableStoreHealth>();

function healthOf(store: HostedRateLimitStore): DurableStoreHealth {
  let health = durableHealth.get(store);
  if (!health) {
    health = {
      retryAt: null,
      failingSince: null,
      probeInFlight: false,
      lastLogAt: null,
    };
    durableHealth.set(store, health);
  }
  return health;
}

/**
 * A healthy setup whose store is full, read-only, busy or over its plan. Read
 * before the pattern below: Redis adds its script wording ("user_script",
 * "running script") to any command that fails inside a script, so a full store
 * would otherwise look like a bad script and refuse every request.
 */
const TEMPORARY_STORE_ERROR =
  /\bOOM\b|maxmemory|READONLY|MISCONF|LOADING|BUSY|MASTERDOWN|CLUSTERDOWN|TRYAGAIN|quota|capacity|max requests limit|limit exceeded/i;

/**
 * Errors that will not clear by waiting: wrong or revoked credentials, and a
 * script or reply the store rejects. These refuse (503) like a missing
 * configuration. Everything else (network, timeout, outage, plan quota) is
 * treated as temporary and served on per-instance limits.
 */
const MISCONFIGURED_STORE_ERROR =
  /WRONGPASS|NOAUTH|NOPERM|unauthori[sz]ed|forbidden|invalid[\w\s]*token|NOSCRIPT|CROSSSLOT|user_script|running script|compiling script|unexpected rate-limit script result/i;

/** Error text safe to log: the client appends the request body (keys). */
function storeErrorSummary(err: unknown): string {
  const message =
    err instanceof Error ? err.message : String(err ?? "unknown error");
  return message.split(", command was:")[0].slice(0, 300);
}

export function classifyStoreError(
  err: unknown,
): "unavailable" | "misconfigured" {
  const summary = storeErrorSummary(err);
  if (TEMPORARY_STORE_ERROR.test(summary)) return "unavailable";
  return MISCONFIGURED_STORE_ERROR.test(summary)
    ? "misconfigured"
    : "unavailable";
}

/** False while a failed store cools down or another request is probing it. */
function claimDurableStore(store: HostedRateLimitStore, now: number): boolean {
  const health = healthOf(store);
  if (health.retryAt === null) return true;
  if (now < health.retryAt || health.probeInFlight) return false;
  health.probeInFlight = true;
  return true;
}

function noteDurableStoreSuccess(store: HostedRateLimitStore, now: number) {
  const health = healthOf(store);
  health.probeInFlight = false;
  if (health.retryAt === null) return;
  const seconds = Math.round((now - (health.failingSince ?? now)) / 1000);
  health.retryAt = null;
  health.failingSince = null;
  health.lastLogAt = null;
  console.warn(
    `[brandcode-mcp] durable rate-limit store recovered after ${seconds}s on per-instance limits`,
  );
}

function noteDurableStoreFailure(
  store: HostedRateLimitStore,
  now: number,
  err: unknown,
  kind: "unavailable" | "misconfigured",
): void {
  const health = healthOf(store);
  health.probeInFlight = false;
  if (kind === "unavailable") {
    health.retryAt = now + DURABLE_STORE_COOLDOWN_MS;
    health.failingSince ??= now;
  } else {
    health.retryAt = null;
    health.failingSince = null;
  }
  if (
    health.lastLogAt !== null &&
    now - health.lastLogAt < DURABLE_STORE_LOG_INTERVAL_MS
  ) {
    return;
  }
  health.lastLogAt = now;
  console.error(
    kind === "unavailable"
      ? `[brandcode-mcp] durable rate-limit store failed; enforcing per-instance limits for ${DURABLE_STORE_COOLDOWN_MS / 1000}s before retrying: ${storeErrorSummary(err)}`
      : `[brandcode-mcp] durable rate-limit store rejected the request (credentials or script); refusing requests: ${storeErrorSummary(err)}`,
  );
}

function memoryCompanion(
  map: WeakMap<HostedRateLimitStore, HostedRateLimitStore>,
  store: HostedRateLimitStore,
): HostedRateLimitStore {
  if (store.mode === "in_process") return store;
  let companion = map.get(store);
  if (!companion) {
    companion = createMemoryRateLimitStore();
    map.set(store, companion);
  }
  return companion;
}

async function checkStoreKeys(
  store: HostedRateLimitStore,
  inputs: HostedRateLimitStoreInput[],
): Promise<HostedRateLimitStoreResult[]> {
  if (store.checkMany) return store.checkMany(inputs);
  return Promise.all(inputs.map((input) => store.check(input)));
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.floor(parsed);
}

function readRedisConfig(env: Record<string, string | undefined>) {
  const pairs: Array<[string, string]> = [
    [REDIS_URL_ENV, REDIS_TOKEN_ENV],
    [UPSTASH_URL_ENV, UPSTASH_TOKEN_ENV],
    [KV_URL_ENV, KV_TOKEN_ENV],
  ];
  for (const [urlEnv, tokenEnv] of pairs) {
    const url = env[urlEnv]?.trim();
    const token = env[tokenEnv]?.trim();
    if (url && token) return { url, token };
  }
  return null;
}

function encodeRateLimitKeyPart(value: string): string {
  return encodeURIComponent(value);
}

/**
 * The key id sits in a hash tag ({...}) in both per-key keys, so the two land
 * in one hash slot and one multi-key script can count them on any Redis,
 * clustered or not. encodeURIComponent escapes braces, so the tag is exact.
 */
function keyIdHashTag(keyId: string): string {
  return `{${encodeRateLimitKeyPart(keyId)}}`;
}

function rateLimitKey(input: {
  environment: string;
  slug: string;
  keyId: string;
}): string {
  return [
    "brandcode",
    "mcp",
    "rate-limit",
    encodeRateLimitKeyPart(input.environment),
    encodeRateLimitKeyPart(input.slug),
    keyIdHashTag(input.keyId),
  ].join(":");
}

function globalRateLimitKey(input: {
  environment: string;
  keyId: string;
}): string {
  return [
    "brandcode",
    "mcp",
    "rate-limit-global",
    encodeRateLimitKeyPart(input.environment),
    keyIdHashTag(input.keyId),
  ].join(":");
}

/**
 * What one IP budget counts: an IPv4 address as is, an IPv6 address by its
 * /64 prefix (one client can hold a whole /64, so per-address buckets would
 * let it mint budgets at will), and an IPv4-mapped IPv6 address as its IPv4
 * address. Anything it cannot parse is counted as given.
 */
export function ipBudgetSubject(ip: string): string {
  if (!ip.includes(":")) return ip;
  const tail = ip.slice(ip.lastIndexOf(":") + 1);
  if (tail.includes(".")) return tail;
  const halves = ip.toLowerCase().split("::");
  if (halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return ip;
  const groups = [...head, ...Array<string>(missing).fill("0"), ...rest];
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return ip;
  const prefix = groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(":");
  return `${prefix}::/64`;
}

function ipRateLimitKey(input: { environment: string; ip: string }): string {
  return [
    "brandcode",
    "mcp",
    "rate-limit-ip",
    encodeRateLimitKeyPart(input.environment),
    encodeRateLimitKeyPart(ipBudgetSubject(input.ip)),
  ].join(":");
}

/**
 * Durable store over Redis REST. `checkMany` counts several keys that share a
 * window in one script call, so an authenticated request costs one round
 * trip instead of one per budget. Exported for tests (fake `eval`).
 */
export function createRedisRateLimitStore(input: {
  redis: Pick<Redis, "eval">;
}): HostedRateLimitStore {
  async function run(
    inputs: HostedRateLimitStoreInput[],
  ): Promise<HostedRateLimitStoreResult[]> {
    const windowMs = inputs[0].windowMs;
    const result = await input.redis.eval<string[], unknown>(
      REDIS_FIXED_WINDOW_SCRIPT,
      inputs.map((entry) => entry.key),
      [String(windowMs)],
    );
    if (!Array.isArray(result) || result.length !== inputs.length * 2) {
      throw new Error("unexpected rate-limit script result");
    }
    return inputs.map((entry, index) => {
      const count = Number(result[index * 2]);
      const ttl = Number(result[index * 2 + 1]);
      if (!Number.isFinite(count)) {
        throw new Error("unexpected rate-limit script result");
      }
      const ttlMs = Number.isFinite(ttl) ? Math.max(0, ttl) : entry.windowMs;
      return { count, resetAt: entry.now + ttlMs };
    });
  }

  const store: HostedRateLimitStore = {
    mode: "durable_shared",
    enforcement: "durable_shared_redis_fixed_window",
    source: "durable shared Redis REST",
    async check(
      checkInput: HostedRateLimitStoreInput,
    ): Promise<HostedRateLimitStoreResult> {
      const [result] = await run([checkInput]);
      return result;
    },
    async checkMany(
      inputs: HostedRateLimitStoreInput[],
    ): Promise<HostedRateLimitStoreResult[]> {
      if (inputs.length === 0) return [];
      const sameWindow = inputs.every(
        (entry) => entry.windowMs === inputs[0].windowMs,
      );
      if (!sameWindow) return Promise.all(inputs.map((entry) => store.check(entry)));
      return run(inputs);
    },
  };
  return store;
}

function defaultStore(
  environment: HostedEnvironment,
): HostedRateLimitStore | null {
  const redisConfig = readRedisConfig(process.env);
  if (redisConfig) {
    defaultRedisStore ??= createRedisRateLimitStore({
      redis: new Redis({
        url: redisConfig.url,
        token: redisConfig.token,
        // Fail fast so a struggling store falls back to per-instance limits
        // instead of stalling requests: one quick retry, and one timeout
        // across both attempts (a function, so each request gets a fresh
        // signal; a timed-out request throws rather than returning null).
        retry: { retries: 1, backoff: () => 50 },
        signal: () => AbortSignal.timeout(DURABLE_STORE_TIMEOUT_MS),
      }),
    });
    return defaultRedisStore;
  }

  if (environment === "production") {
    // Per-instance memory is not a real limit on a horizontally scaled
    // deployment — production refuses to run without the shared store.
    console.error(
      `[brandcode-mcp] production rate limiting requires a durable Redis store (${REDIS_URL_ENV}/${REDIS_TOKEN_ENV}, ${UPSTASH_URL_ENV}/${UPSTASH_TOKEN_ENV}, or ${KV_URL_ENV}/${KV_TOKEN_ENV}); refusing requests`,
    );
    return null;
  }

  defaultMemoryStore ??= createMemoryRateLimitStore();
  return defaultMemoryStore;
}

function resolveOptions(
  options: HostedRateLimitOptions | false | undefined,
  environment: HostedEnvironment,
): ResolvedRateLimitOptions {
  const production = environment === "production";
  const maxRequests = positiveInt(
    process.env[MAX_REQUESTS_ENV],
    DEFAULT_MAX_REQUESTS,
  );
  const globalMaxRequests = positiveInt(
    process.env[GLOBAL_MAX_REQUESTS_ENV],
    DEFAULT_GLOBAL_MAX_REQUESTS,
  );
  const ipMaxRequests = positiveInt(
    process.env[IP_MAX_REQUESTS_ENV],
    DEFAULT_IP_MAX_REQUESTS,
  );
  const windowSeconds = positiveInt(
    process.env[WINDOW_SECONDS_ENV],
    DEFAULT_WINDOW_MS / 1000,
  );

  if (options === false) {
    // Code-level seam only (tests / embedded callers). No env var reaches it.
    return {
      enabled: false,
      maxRequests,
      globalMaxRequests,
      ipMaxRequests,
      windowMs: windowSeconds * 1000,
      now: Date.now,
      store: null,
      source: "rate limiting disabled by router option",
    };
  }

  // The operator kill switch is honored only outside production.
  const envDisabled = !production && process.env[DISABLED_ENV] === "1";
  if (production && process.env[DISABLED_ENV] === "1") {
    console.error(
      `[brandcode-mcp] ${DISABLED_ENV}=1 is ignored in production; rate limiting stays enforced`,
    );
  }
  const enabled = options?.enabled ?? !envDisabled;

  return {
    enabled,
    maxRequests: options?.maxRequests ?? maxRequests,
    globalMaxRequests: options?.globalMaxRequests ?? globalMaxRequests,
    ipMaxRequests: options?.ipMaxRequests ?? ipMaxRequests,
    windowMs: options?.windowMs ?? windowSeconds * 1000,
    now: options?.now ?? Date.now,
    store: options?.store ?? (enabled ? defaultStore(environment) : null),
    source:
      options?.source ??
      (envDisabled
        ? "hosted rate-limit config (disabled by operator flag)"
        : "hosted rate-limit config"),
  };
}

export function createMemoryRateLimitStore(): HostedRateLimitStore {
  const buckets = new Map<string, { windowStart: number; count: number }>();
  let lastPruneAt = Number.NEGATIVE_INFINITY;
  return {
    mode: "in_process",
    enforcement: "in_process_fixed_window",
    source: "in-process memory fallback",
    buckets,
    async check(
      input: HostedRateLimitStoreInput,
    ): Promise<HostedRateLimitStoreResult> {
      // Bound memory on long-lived instances (many distinct client IPs).
      // Finished windows are dropped; live counters never are, so flooding
      // new keys cannot reset anyone's budget. When the store is still full,
      // new keys are counted in hashed overflow shards until windows finish
      // (at most MAX + SHARDS buckets).
      let key = input.key;
      if (!buckets.has(key) && buckets.size >= MEMORY_STORE_MAX_BUCKETS) {
        if (input.now - lastPruneAt >= MEMORY_STORE_PRUNE_INTERVAL_MS) {
          lastPruneAt = input.now;
          for (const [bucketKey, value] of buckets) {
            if (input.now >= value.windowStart + input.windowMs) {
              buckets.delete(bucketKey);
            }
          }
        }
        if (buckets.size >= MEMORY_STORE_MAX_BUCKETS) {
          key = overflowKey(input.key);
        }
      }

      const existing = buckets.get(key);
      const windowExpired =
        !existing || input.now >= existing.windowStart + input.windowMs;
      const bucket = windowExpired
        ? { windowStart: input.now, count: 0 }
        : existing;

      bucket.count += 1;
      buckets.set(key, bucket);

      return {
        count: bucket.count,
        resetAt: bucket.windowStart + input.windowMs,
      };
    },
  };
}

function disabledSnapshot(source: string): HostedRateLimitSnapshot {
  return {
    status: "disabled",
    enforced: false,
    enforcement: "none",
    scope: "per_key_per_brand",
    limit: null,
    remaining: null,
    window_ms: null,
    reset_at: null,
    retry_after_seconds: null,
    release_gate: "blocked",
    blocker_owner: OPS_OWNER,
    required_before_public_release:
      "Implement durable shared hosted rate-limit enforcement before broad public release",
    source,
    global: null,
  };
}

function windowSnapshot(
  scope: HostedRateLimitWindowSnapshot["scope"],
  limit: number,
  result: HostedRateLimitStoreResult,
  windowMs: number,
): HostedRateLimitWindowSnapshot {
  return {
    scope,
    limit,
    remaining: Math.max(limit - result.count, 0),
    window_ms: windowMs,
    reset_at: new Date(result.resetAt).toISOString(),
  };
}

function activeSnapshot(input: {
  limit: number;
  remaining: number;
  windowMs: number;
  resetAt: number;
  retryAfterSeconds: number | null;
  source: string;
  store: HostedRateLimitStore;
  global: HostedRateLimitWindowSnapshot | null;
  /** The durable store failed and `store` is its per-instance stand-in. */
  degraded?: boolean;
}): HostedRateLimitSnapshot {
  const durable = input.store.mode === "durable_shared";
  return {
    status: input.degraded
      ? "degraded_in_process"
      : durable
        ? "active_durable_shared"
        : "active_pre_release_in_process",
    enforced: true,
    enforcement: input.store.enforcement,
    scope: "per_key_per_brand",
    limit: input.limit,
    remaining: input.remaining,
    window_ms: input.windowMs,
    reset_at: new Date(input.resetAt).toISOString(),
    retry_after_seconds: input.retryAfterSeconds,
    release_gate: "blocked",
    blocker_owner: OPS_OWNER,
    required_before_public_release: input.degraded
      ? "Restore durable shared hosted rate-limit store availability; per-instance limits are standing in"
      : durable
        ? "Capture command-backed hosted durable/shared rate-limit proof and explicit release approval before broad public release"
        : "Replace in-process pre-release enforcement with durable shared hosted rate-limit enforcement before broad public release",
    source: input.degraded
      ? `${input.source}; durable shared store unavailable, ${input.store.source} standing in`
      : `${input.source}; ${input.store.source}`,
    global: input.global,
  };
}

function unavailableSnapshot(input: {
  maxRequests: number;
  windowMs: number;
  source: string;
  store: HostedRateLimitStore | null;
}): HostedRateLimitSnapshot {
  return {
    status: "unavailable",
    enforced: false,
    enforcement: "durable_shared_unavailable",
    scope: "per_key_per_brand",
    limit: input.maxRequests,
    remaining: null,
    window_ms: input.windowMs,
    reset_at: null,
    retry_after_seconds: null,
    release_gate: "blocked",
    blocker_owner: OPS_OWNER,
    required_before_public_release:
      "Restore durable shared hosted rate-limit store availability before public release or broad hosted access",
    source: input.store
      ? `${input.source}; ${input.store.source}`
      : `${input.source}; durable shared store not configured`,
    global: null,
  };
}

function retryAfter(resetAt: number, now: number): number {
  return Math.max(1, Math.ceil((resetAt - now) / 1000));
}

/**
 * Per-key limits: one budget per (key, slug) and one per key across all
 * slugs. Both buckets are incremented on every authenticated request; the
 * request is allowed only if both are within budget.
 */
export async function checkHostedRateLimit(input: {
  slug: string;
  auth: BrandcodeMcpAuthInfo;
  options?: HostedRateLimitOptions | false;
}): Promise<HostedRateLimitResult> {
  const options = resolveOptions(input.options, input.auth.environment);
  if (!options.enabled) {
    return {
      allowed: true,
      snapshot: disabledSnapshot(options.source),
    };
  }
  const store = options.store;
  if (!store) {
    return {
      allowed: false,
      error: "rate_limit_store_misconfigured",
      snapshot: unavailableSnapshot({
        maxRequests: options.maxRequests,
        windowMs: options.windowMs,
        source: options.source,
        store: null,
      }),
    };
  }

  const now = options.now();
  const slugKey = rateLimitKey({
    environment: input.auth.environment,
    slug: input.slug,
    keyId: input.auth.keyId,
  });
  const globalKey = globalRateLimitKey({
    environment: input.auth.environment,
    keyId: input.auth.keyId,
  });

  const checks: HostedRateLimitStoreInput[] = [
    {
      key: slugKey,
      maxRequests: options.maxRequests,
      windowMs: options.windowMs,
      now,
    },
    {
      key: globalKey,
      maxRequests: options.globalMaxRequests,
      windowMs: options.windowMs,
      now,
    },
  ];

  // A durable store that is temporarily failing (outage, quota, timeout) is
  // skipped for a short cool-down, then probed by one request at a time;
  // meanwhile both budgets are enforced per instance instead of refusing
  // every request. A store that rejects our credentials or script refuses,
  // like a missing configuration.
  let activeStore = store;
  let degraded = false;
  if (store.mode === "durable_shared" && !claimDurableStore(store, now)) {
    activeStore = memoryCompanion(fallbackMemoryStores, store);
    degraded = true;
  }

  let slugResult: HostedRateLimitStoreResult;
  let globalResult: HostedRateLimitStoreResult;
  try {
    [slugResult, globalResult] = await checkStoreKeys(activeStore, checks);
    if (!degraded && store.mode === "durable_shared") {
      noteDurableStoreSuccess(store, options.now());
    }
  } catch (err) {
    if (activeStore.mode !== "durable_shared") {
      throw new Error("Hosted rate-limit store failed");
    }
    const kind = classifyStoreError(err);
    noteDurableStoreFailure(store, options.now(), err, kind);
    if (kind === "misconfigured") {
      return {
        allowed: false,
        error: "rate_limit_store_misconfigured",
        snapshot: unavailableSnapshot({
          maxRequests: options.maxRequests,
          windowMs: options.windowMs,
          source: options.source,
          store,
        }),
      };
    }
    activeStore = memoryCompanion(fallbackMemoryStores, store);
    degraded = true;
    [slugResult, globalResult] = await checkStoreKeys(activeStore, checks);
  }

  const slugAllowed = slugResult.count <= options.maxRequests;
  const globalAllowed = globalResult.count <= options.globalMaxRequests;
  const allowed = slugAllowed && globalAllowed;
  const global = windowSnapshot(
    "per_key_all_brands",
    options.globalMaxRequests,
    globalResult,
    options.windowMs,
  );
  const slugRemaining = Math.max(options.maxRequests - slugResult.count, 0);

  let retryAfterSeconds: number | null = null;
  if (!slugAllowed) retryAfterSeconds = retryAfter(slugResult.resetAt, now);
  if (!globalAllowed) {
    retryAfterSeconds = Math.max(
      retryAfterSeconds ?? 0,
      retryAfter(globalResult.resetAt, now),
    );
  }

  return {
    allowed,
    ...(degraded ? { degraded: true } : {}),
    snapshot: activeSnapshot({
      limit: options.maxRequests,
      // Headers advertise the tighter of the two budgets.
      remaining: Math.min(slugRemaining, global.remaining),
      windowMs: options.windowMs,
      resetAt:
        !globalAllowed && globalResult.resetAt > slugResult.resetAt
          ? globalResult.resetAt
          : slugResult.resetAt,
      retryAfterSeconds,
      source: options.source,
      store: activeStore,
      global,
      degraded,
    }),
  };
}

export interface HostedIpRateLimitResult {
  allowed: boolean;
  error?: HostedRateLimitError;
  window: HostedRateLimitWindowSnapshot | null;
  retryAfterSeconds: number | null;
}

/**
 * Pre-auth per-client-IP budget. Runs before any bearer validation so a
 * single source cannot drive unbounded UCS key-validation calls. The budget
 * is deliberately generous (default 300/min) so NAT'd teams are unaffected.
 *
 * Counted in per-instance memory even when a durable store is configured, so
 * unauthenticated traffic never spends shared-store commands and a shared
 * store outage cannot refuse requests before they reach key validation.
 * Production without a configured durable store still refuses here.
 */
export async function checkHostedIpRateLimit(input: {
  ip: string;
  environment: HostedEnvironment;
  options?: HostedRateLimitOptions | false;
}): Promise<HostedIpRateLimitResult> {
  const options = resolveOptions(input.options, input.environment);
  if (!options.enabled) {
    return { allowed: true, window: null, retryAfterSeconds: null };
  }
  if (!options.store) {
    return {
      allowed: false,
      error: "rate_limit_store_misconfigured",
      window: null,
      retryAfterSeconds: null,
    };
  }
  const store = memoryCompanion(ipMemoryStores, options.store);
  const now = options.now();
  const result = await store.check({
    key: ipRateLimitKey({ environment: input.environment, ip: input.ip }),
    maxRequests: options.ipMaxRequests,
    windowMs: options.windowMs,
    now,
  });
  const allowed = result.count <= options.ipMaxRequests;
  return {
    allowed,
    window: windowSnapshot(
      "per_client_ip",
      options.ipMaxRequests,
      result,
      options.windowMs,
    ),
    retryAfterSeconds: allowed ? null : retryAfter(result.resetAt, now),
  };
}

/**
 * Resolve the client IP from the platform-trusted header.
 *
 * On Vercel, `x-real-ip` and `x-forwarded-for` are set by the edge and any
 * client-supplied values are overwritten, so they are trustworthy there.
 * `x-real-ip` is preferred; the first hop of `x-forwarded-for` is the
 * fallback. The local Node entry (src/index-http.ts) overwrites `x-real-ip`
 * with the socket address for the same guarantee. Values that do not look
 * like an IP collapse to a shared "invalid" bucket so attacker-chosen
 * strings cannot mint unlimited buckets.
 */
export function clientIpFromHeaders(headers: Headers): string {
  const candidates = [
    headers.get("x-real-ip"),
    headers.get("x-forwarded-for")?.split(",")[0],
  ];
  for (const raw of candidates) {
    const value = raw?.trim();
    if (!value) continue;
    if (value.length <= 64 && /^[0-9A-Fa-f:.]+$/.test(value)) return value;
    return "invalid";
  }
  return "unknown";
}

export function hostedRateLimitHeaders(
  snapshot: HostedRateLimitSnapshot,
): HeadersInit {
  if (!snapshot.enforced) return {};
  const headers: Record<string, string> = {
    "x-ratelimit-limit": String(snapshot.limit),
    "x-ratelimit-remaining": String(snapshot.remaining),
  };
  if (snapshot.reset_at) {
    headers["x-ratelimit-reset"] = String(
      Math.ceil(new Date(snapshot.reset_at).getTime() / 1000),
    );
  }
  if (snapshot.retry_after_seconds) {
    headers["retry-after"] = String(snapshot.retry_after_seconds);
  }
  return headers;
}
