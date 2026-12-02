// Pure assertions on hosted brand_runtime payloads, shared by
// scripts/hosted-mcp-smoke.mjs and its unit tests. Zero dependencies so the
// smoke script can import it without a build step.

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function colorCount(runtime) {
  const colors = isRecord(runtime?.identity) ? runtime.identity.colors : null;
  return isRecord(colors)
    ? Object.values(colors).filter((v) => typeof v === "string" && v.length > 0).length
    : 0;
}

/**
 * Evaluate one brand_runtime slice response. Returns { ok, detail }.
 *
 * Catches the 2026-10 production regression: the raw brandInstance was
 * served as the runtime, so `full` was elided by the response cap and
 * `visual`/`minimal` came back with no identity at all.
 *
 * options.requireRules (slice 'rules' only): the smoke brand is known to
 * have compiled working rules, so "not available for this brand" fails.
 */
export function evaluateRuntimeSlice(slice, payload, options = {}) {
  if (!isRecord(payload)) {
    return { ok: false, detail: `brand_runtime ${slice} returned no payload` };
  }
  if (isRecord(payload.response_overflow) && payload.response_overflow.runtime) {
    return {
      ok: false,
      detail: `brand_runtime ${slice} runtime was elided by the response cap`,
    };
  }
  if (slice === "rules") return evaluateRulesSection(payload, options);
  const runtime = payload.runtime;
  if (!isRecord(runtime)) {
    return { ok: false, detail: `brand_runtime ${slice} returned no runtime` };
  }
  // A UCS runtime contract (schemaVersion) carries identity elsewhere; only
  // the legacy/normalized runtime shape is held to the identity check.
  const isContract =
    typeof runtime.schemaVersion === "string" &&
    runtime.schemaVersion.startsWith("brandcode-runtime-contract/");
  if (!isContract && (slice === "minimal" || slice === "visual" || slice === "full")) {
    if (colorCount(runtime) === 0) {
      return {
        ok: false,
        detail: `brand_runtime ${slice} returned no identity colors`,
      };
    }
  }
  if (!isContract && slice === "voice" && !isRecord(runtime.voice)) {
    return { ok: false, detail: "brand_runtime voice returned no voice section" };
  }
  // The voice slice returns the whole verbal identity; a 1,500-char cut is
  // the pre-2026-11 summary contract (an old deployment).
  if (
    !isContract &&
    slice === "voice" &&
    runtime.voice.verbal_identity_truncated === true &&
    typeof runtime.voice.verbal_identity === "string" &&
    runtime.voice.verbal_identity.length <= 1500
  ) {
    return {
      ok: false,
      detail: "brand_runtime voice returned a 1,500-char summary instead of the whole verbal identity",
    };
  }
  return {
    ok: true,
    detail: isContract
      ? `brand_runtime ${slice} returned a runtime contract`
      : slice === "voice"
        ? "brand_runtime voice returned a voice section"
        : `brand_runtime ${slice} returned identity (${colorCount(runtime)} colors)`,
  };
}

/**
 * Evaluate one brand_runtime slice='rules' response. A section the brand
 * lacks is a valid answer ("not available for this brand") unless
 * options.requireRules says the brand has rules; an error (including a
 * Studio that does not serve the rules route), a missing runtime, or an
 * available section with neither content nor a part list is not.
 */
function evaluateRulesSection(payload, options = {}) {
  if (typeof payload.error === "string") {
    return { ok: false, detail: `brand_runtime rules returned ${payload.error}` };
  }
  const runtime = payload.runtime;
  if (!isRecord(runtime) || runtime.slice_type !== "rules") {
    return { ok: false, detail: "brand_runtime rules returned no rules section" };
  }
  const section = typeof runtime.section === "string" ? runtime.section : "?";
  if (runtime.available === false) {
    return {
      ok: options.requireRules !== true,
      detail: `brand_runtime rules '${section}' is not available for this brand`,
    };
  }
  const hasContent =
    typeof runtime.content === "string"
      ? runtime.content.length > 0
      : Array.isArray(runtime.content) || isRecord(runtime.content);
  if (!hasContent && !(runtime.too_large === true && Array.isArray(runtime.parts))) {
    return { ok: false, detail: `brand_runtime rules '${section}' returned no content` };
  }
  return {
    ok: true,
    detail: `brand_runtime rules '${section}' returned ${runtime.too_large === true ? "a part list" : "content"}`,
  };
}
