// Taste-guidance verdict for the hosted MCP smoke harness. Zero-dependency so
// tests can import it without running the smoke (same pattern as
// hosted-runtime-checks.mjs).

export const REQUIRE_TASTE_GUIDANCE_ENV = "BRANDCODE_MCP_SMOKE_REQUIRE_TASTE_GUIDANCE";
export const REQUIRE_TASTE_GUIDANCE_FLAG = "--require-taste-guidance";

/** Opt-in strict check: off unless the flag is passed or the env var is "1"/"true". */
export function tasteGuidanceRequired(argv = [], env = {}) {
  if (argv.includes(REQUIRE_TASTE_GUIDANCE_FLAG)) return true;
  const raw = String(env[REQUIRE_TASTE_GUIDANCE_ENV] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/**
 * Combine the taste_guidance_status values brand_runtime reported for the
 * slices that load guidance (voice, full) into one smoke check.
 *
 * available / empty -> pass (the hosted server reached the guidance route).
 * unavailable or missing -> fail when required, otherwise skipped, so the
 * daily --strict run keeps passing until both deploys are live.
 */
export function evaluateTasteGuidance(statuses, { required = false } = {}) {
  const seen = (Array.isArray(statuses) ? statuses : []).filter(
    (value) => typeof value === "string",
  );
  const status = seen.includes("unavailable")
    ? "unavailable"
    : seen.includes("available")
      ? "available"
      : seen.includes("empty")
        ? "empty"
        : null;
  const evidence = {
    taste_guidance_status: status,
    taste_guidance_required: required,
  };

  if (status === "available") {
    return { status: "pass", detail: "Approved taste guidance loaded through the hosted server", evidence };
  }
  if (status === "empty") {
    return {
      status: "pass",
      detail: "Taste guidance route reachable; the brand has no approved guidance yet",
      evidence,
    };
  }

  const what =
    status === "unavailable"
      ? "Taste guidance was unavailable: the hosted server could not load it from Brandcode Studio"
      : "brand_runtime did not report taste_guidance_status for the voice or full slice";
  if (required) {
    return { status: "fail", detail: `${what} (required)`, evidence };
  }
  return {
    status: "skipped",
    detail: `${what}; not enforced (pass ${REQUIRE_TASTE_GUIDANCE_FLAG} or set ${REQUIRE_TASTE_GUIDANCE_ENV}=1 to fail on this)`,
    evidence,
  };
}
