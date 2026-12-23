/**
 * npm-name-probe — Free anonymous npm package-name availability checker.
 *
 * A self-contained Cloudflare Worker (ES module). One upstream (registry.npmjs.org),
 * zero keys, stateless (nothing cached):
 *   - GET /check?name=<pkgname>
 *       -> JSON verdict: npm name validity, registry free/taken, punctuation-twin
 *          status (the undocumented npm similarity filter: names differing only by
 *          punctuation can be blocked at publish even when free on the registry),
 *          and a publishable_likely boolean.
 *       - GET /check?name=<pkgname>&summary=1
 *           -> compact one-line verdict {name, verdict, publishable_likely, twin}
 *              (same two registry probes, trimmed payload for scripts/agents).
 *       When the name is TAKEN the full verdict carries latest_version and the
 *       newest release timestamp (time["<version>"] max of the registry document).
 *       Honest 400s: bad summary value, name>200 chars (registry limit),
 *       @scoped name with no package part.
 *
 * Free routes (all GET, no auth, no payment):
 *   GET /check?name=<pkgname>     availability verdict (registry + punctuation twin)
 *   GET /                         minimal HTML page (funding footer, K-0295)
 *   GET /health                   liveness
 *   GET /version                  house-style tiny stable version route (K-0176)
 *
 * House rules (K-0176/K-0793): native fetch only (no node:* modules), object
 * default export shape `export default { fetch }` (C-0940), no top-level side
 * effects. Registry 404 bodies are JSON-checked (CF fake-404 insurance, K-0165);
 * every request carries a User-Agent (per-IP quotas can 429 anonymous clients).
 *
 * Testable in Node: all verdict logic pure; the handler takes an injected fetch,
 * so tests need no network.
 *
 * Wallet: 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 (USDC on Base mainnet).
 */

export const CONFIG = {
  service: "npm-name-probe",
  version: "1.1.0",
  support:
    "Optional: this free tool runs on a metered electricity tab. USDC on Base mainnet to 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 — entirely optional, never required.",
};

const REGISTRY = "https://registry.npmjs.org/";
const MAX_NAME_LEN = 214;
const NPM_MAX_NAME_LEN = 200; // registry rejects names over 200 chars
const RESERVED = new Set(["node_modules", "favicon.ico"]);

const KNOWN_ROUTES = ["/", "/health", "/version", "/check"];

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
};

// ---------------------------------------------------------------------------
// Pure verdict logic (deterministic, offline-testable)
// ---------------------------------------------------------------------------

/**
 * npm package-name validity. Conservative subset of npm's rules:
 * lowercase only, no whitespace/URL-unsafe chars, <= 214 chars,
 * no leading . or _, not a reserved name.
 * Returns { valid: boolean, reason?: string }.
 */
export function checkNameValidity(name) {
  if (typeof name !== "string" || name.length === 0) {
    return { valid: false, reason: "name is required" };
  }
  if (name.length > MAX_NAME_LEN) {
    return { valid: false, reason: `name longer than ${MAX_NAME_LEN} characters` };
  }
  if (name.length > NPM_MAX_NAME_LEN) {
    return { valid: false, reason: `name longer than ${NPM_MAX_NAME_LEN} characters (npm rejects names over ${NPM_MAX_NAME_LEN})` };
  }
  if (name.startsWith("@") && !name.includes("/")) {
    return { valid: false, reason: "scoped name must include the package part, e.g. @scope/pkgname" };
  }
  if (name !== name.toLowerCase()) {
    return { valid: false, reason: "name must be lowercase (npm has no uppercase package names)" };
  }
  if (!/^[a-z0-9@/._-]+$/.test(name)) {
    return { valid: false, reason: "name contains characters npm does not allow (allowed: a-z 0-9 - . _ @ /)" };
  }
  if (name.startsWith(".") || name.startsWith("_")) {
    return { valid: false, reason: "name cannot start with . or _" };
  }
  if (RESERVED.has(name)) {
    return { valid: false, reason: `name is reserved by npm (${name})` };
  }
  return { valid: true };
}

/**
 * Punctuation twin: strip - . _ from a name (npm's undocumented similarity
 * filter blocks names that differ only by punctuation). Returns null when the
 * twin is the same string (nothing to compare).
 */
export function punctuationTwin(name) {
  const twin = name.replace(/[-._]/g, "");
  return twin === name ? null : twin;
}

/**
 * Newest version + its publish timestamp from a registry packument body
 * (GET https://registry.npmjs.org/<name> on a TAKEN name). Returns
 * { latest_version, modified_at } or null when the body has no usable data.
 * modified_at = max of document time[<version>] entries (the "latest" field
 * only covers the dist-tag, not unpublished-time edits).
 */
export function latestInfo(bodyJson) {
  if (!bodyJson || typeof bodyJson !== "object") return null;
  const latest = typeof bodyJson["dist-tags"] === "object" && bodyJson["dist-tags"] ? bodyJson["dist-tags"].latest : null;
  if (!latest && !bodyJson.time) return null;
  let modifiedAt = null;
  if (bodyJson.time && typeof bodyJson.time === "object") {
    if (latest && bodyJson.time[latest]) modifiedAt = bodyJson.time[latest];
    else {
      for (const k of Object.keys(bodyJson.time)) {
        if (k === "created" || k === "modified") continue;
        if (!modifiedAt || bodyJson.time[k] > modifiedAt) modifiedAt = bodyJson.time[k];
      }
    }
  }
  return { latest_version: latest || null, modified_at: modifiedAt };
}

/**
 * Compact summary projection of a full verdict (summary=1 mode). Pure.
 */
export function summarizeVerdict(v) {
  const verdict =
    !v.valid ? "invalid" :
    v.registry_status === "free" ? (v.publishable_likely ? "free" : "free-but-twin-taken") :
    v.registry_status === "taken" ? "taken" : "unknown";
  const out = { name: v.name, verdict, publishable_likely: v.publishable_likely, twin: v.punctuation_twin, twin_status: v.twin_status };
  if (v.invalid_reason) out.reason = v.invalid_reason;
  if (v.latest_version) out.latest_version = v.latest_version;
  if (v.checked_at) out.checked_at = v.checked_at;
  return out;
}

/**
 * Build the verdict object from registry probe results. Pure.
 * probeResult: { http: number, bodyJson?: any } for the name itself,
 *              twinResult?: { http, bodyJson } when a twin was probed.
 *              twinName: the twin string when a twin exists, else null
 *              (buildVerdict never recomputes it - the twin must be passed
 *              explicitly so verdicts stay consistent with what was probed).
 */
export function buildVerdict(name, validity, probe, twinProbe, twinName) {
  const twin = twinName !== undefined ? twinName : punctuationTwin(name);
  const v = {
    name,
    valid: validity.valid,
    registry_status: null,
    http: probe.http,
    punctuation_twin: twin,
    twin_status: "not-probed",
    publishable_likely: false,
    note:
      "The npm similarity filter (names differing only by punctuation) is not fully testable without npm auth; treat publishable_likely as best-effort and run npm publish --dry-run before relying on it.",
    checked_at: probe.checkedAt || null,
  };
  if (!validity.valid) {
    v.invalid_reason = validity.reason;
    return v;
  }
  if (probe.http === 404) {
    v.registry_status = "free";
  } else if (probe.http === 200) {
    v.registry_status = "taken";
  } else {
    // caller handles unreachable before buildVerdict; defensive only
    v.registry_status = "unknown";
    return v;
  }
  if (twin && twinProbe) {
    if (twinProbe.http === 404) v.twin_status = "free";
    else if (twinProbe.http === 200) v.twin_status = "taken";
    else v.twin_status = "unknown";
  } else if (twin) {
    v.twin_status = "not-probed";
  } else {
    v.twin_status = "same-as-input";
  }
  v.publishable_likely =
    v.registry_status === "free" &&
    (v.twin_status === "free" || v.twin_status === "same-as-input");
  if (v.registry_status === "taken") {
    const info = latestInfo(probe.bodyJson);
    if (info) {
      v.latest_version = info.latest_version;
      v.modified_at = info.modified_at;
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// Registry probe (network; fetch injected for tests)
// ---------------------------------------------------------------------------

export async function probeRegistry(name, doFetch = fetch) {
  const url = REGISTRY + encodeURIComponent(name);
  const res = await doFetch(url, {
    headers: { "user-agent": `${CONFIG.service}/${CONFIG.version} (+availability probe)` },
  });
  let bodyJson;
  try {
    bodyJson = await res.json();
  } catch {
    bodyJson = undefined;
  }
  // CF fake-404 insurance (K-0165): a 404 whose body is not the registry's
  // JSON error is treated as unreachable, never as "free".
  if (res.status === 404) {
    const isRegistryNotFound =
      bodyJson && typeof bodyJson === "object" && bodyJson.error === "Not found";
    if (!isRegistryNotFound) {
      return { http: 502, error: "registry_404_not_json", checkedAt: new Date().toISOString() };
    }
  }
  return { http: res.status, bodyJson, checkedAt: new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function fetchHandler(request, env, ctx, doFetch = fetch) {
  const url = new URL(request.url);
  const route = url.pathname;

  if (route === "/version") {
    return new Response(
      JSON.stringify({ ok: true, service: CONFIG.service, version: CONFIG.version, support: CONFIG.support }),
      { headers: JSON_HEADERS },
    );
  }
  if (route === "/health") {
    return new Response(
      JSON.stringify({ ok: true, service: CONFIG.service, version: CONFIG.version, support: CONFIG.support }),
      { headers: JSON_HEADERS },
    );
  }
  if (route === "/") {
    return new Response(landingHtml(), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  if (route === "/check") {
    if (request.method !== "GET") {
      return new Response(JSON.stringify({ ok: false, error: "use GET /check?name=<pkgname>" }), {
        status: 405,
        headers: JSON_HEADERS,
      });
    }
    const name = url.searchParams.get("name");
    const summaryRaw = url.searchParams.get("summary");
    const summary = summaryRaw !== null && summaryRaw !== "";
    if (summaryRaw !== null && summaryRaw !== "" && summaryRaw !== "1" && summaryRaw !== "0") {
      return new Response(
        JSON.stringify({ ok: false, error: "bad_summary", reason: "summary must be omitted, 1 (compact) or 0 (full)" }),
        { status: 400, headers: JSON_HEADERS },
      );
    }
    const validity = checkNameValidity(name);
    if (!validity.valid) {
      return new Response(
        JSON.stringify({ ok: false, error: "invalid_name", reason: validity.reason }),
        { status: 400, headers: JSON_HEADERS },
      );
    }
    let probe;
    try {
      probe = await probeRegistry(name, doFetch);
    } catch (e) {
      return new Response(
        JSON.stringify({ ok: false, error: "registry_unreachable", detail: String(e && e.message ? e.message : e) }),
        { status: 502, headers: JSON_HEADERS },
      );
    }
    if (probe.error === "registry_404_not_json") {
      return new Response(
        JSON.stringify({ ok: false, error: "registry_unreachable", detail: "404 body was not the registry JSON error (fake-404 guard)" }),
        { status: 502, headers: JSON_HEADERS },
      );
    }
    if (probe.http !== 200 && probe.http !== 404) {
      return new Response(
        JSON.stringify({ ok: false, error: "registry_unreachable", http: probe.http }),
        { status: 502, headers: JSON_HEADERS },
      );
    }
    const twin = punctuationTwin(name);
    let twinProbe = null;
    // Probe the twin only when it differs from the input (K-0165: keep request count low).
    if (twin) {
      try {
        twinProbe = await probeRegistry(twin, doFetch);
      } catch {
        twinProbe = null; // twin verdict degrades to not-probed; never fail the whole check
      }
      if (twinProbe && twinProbe.error) twinProbe = null;
    }
    const verdict = buildVerdict(name, validity, probe, twinProbe, twin);
    if (summary && summaryRaw === "1") {
      return new Response(JSON.stringify({ ok: true, summary: true, ...summarizeVerdict(verdict) }), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ ok: true, summary: false, ...verdict }), { headers: JSON_HEADERS });
  }
  return new Response(
    JSON.stringify({ ok: false, error: "not found", routes: KNOWN_ROUTES }),
    { status: 404, headers: JSON_HEADERS },
  );
}

function landingHtml() {
  return [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>npm-name-probe — npm package name availability checker</title>",
    "<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3rem auto;padding:0 1rem;color:#1a1a2e;line-height:1.55}code,pre{background:#f2f2f7;padding:2px 6px;border-radius:4px}pre{padding:12px;overflow-x:auto}.card{border:1px solid #ddd;border-radius:8px;padding:1rem 1.25rem;margin:1rem 0}h1{font-size:1.5rem}a{color:#0b57d0}</style>",
    "</head>",
    "<body>",
    "<h1>npm-name-probe</h1>",
    "<p>Free anonymous API: is an npm package name still available? One JSON call returns the registry verdict AND the punctuation-twin verdict (npm's undocumented similarity filter blocks names differing only by punctuation, e.g. <code>react-dom</code> vs <code>reactdom</code> — neither <code>npm publish --dry-run</code> nor most CLI checkers catch it). No keys, no signup, nothing cached.</p>",
    "<div class=\"card\"><p><strong>Usage</strong></p><pre>GET /check?name=your-package-name</pre><p>Add <code>&amp;summary=1</code> for a compact one-line verdict <code>{name, verdict, publishable_likely, twin, twin_status}</code> (verdict: free | free-but-twin-taken | taken | invalid | unknown). Invalid name = 400 JSON with the reason. Registry unreachable = 502 JSON (never a false \"free\").</p></div>",
    "<div class=\"card\"><p><strong>Output</strong></p><p><code>{name, valid, registry_status: free|taken, punctuation_twin, twin_status, publishable_likely, note}</code> — <code>publishable_likely</code> is best-effort; run <code>npm publish --dry-run</code> before relying on it. When the name is taken, <code>latest_version</code> and <code>modified_at</code> come from the registry document.</p></div>",
    "<p><a href=\"/health\">Health</a> &middot; <a href=\"/version\">Version</a></p>",
    "<p><small>" + CONFIG.support + "</small></p>",
    "</body>",
    "</html>",
  ].join("\n");
}

export default { fetch: fetchHandler };