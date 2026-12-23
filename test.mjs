/**
 * Offline tests for npm-name-probe (no network; verdict logic pure, handler fetch-injected).
 * Run: node --test worker/npm-name-probe/test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONFIG, checkNameValidity, punctuationTwin, buildVerdict, latestInfo, summarizeVerdict, probeRegistry, fetchHandler,
} from "./index.js";

// --- Pure: name validity -----------------------------------------------------

test("checkNameValidity: accepts plain names, rejects invalid ones with reasons", () => {
  assert.equal(checkNameValidity("zerokey-utils").valid, true);
  assert.equal(checkNameValidity("react-dom").valid, true);
  assert.equal(checkNameValidity("@scope/pkg").valid, true);
  assert.equal(checkNameValidity("my.lib_v2-1").valid, true);
  assert.equal(checkNameValidity("").valid, false);
  assert.equal(checkNameValidity("ZeroKey").valid, false); // uppercase
  assert.equal(checkNameValidity(".hidden").valid, false); // leading .
  assert.equal(checkNameValidity("_private").valid, false); // leading _
  assert.equal(checkNameValidity("node_modules").valid, false); // reserved
  assert.equal(checkNameValidity("favicon.ico").valid, false); // reserved
  assert.equal(checkNameValidity("has space").valid, false);
  assert.equal(checkNameValidity("a".repeat(215)).valid, false); // too long
  assert.equal(checkNameValidity("a".repeat(214)).valid, false); // >200 rejected by npm (C-1087: honest 200 rule replaces the old 214 boundary)
  assert.equal(checkNameValidity("a".repeat(201)).valid, false); // npm rejects >200
  assert.equal(checkNameValidity("a".repeat(200)).valid, true); // npm boundary ok
  assert.equal(checkNameValidity("@scope").valid, false); // scoped name needs package part
});

// --- Pure: punctuation twin ----------------------------------------------------

test("punctuationTwin: strips - . _ ; null when unchanged", () => {
  assert.equal(punctuationTwin("zerokey-utils"), "zerokeyutils");
  assert.equal(punctuationTwin("react-dom"), "reactdom");
  assert.equal(punctuationTwin("my.lib"), "mylib");
  assert.equal(punctuationTwin("plainname"), null);
});

// --- Pure: verdict assembly -----------------------------------------------------

const t = (iso) => iso;

test("buildVerdict: registry free + twin free => publishable_likely true", () => {
  const v = buildVerdict("zerokey-utils", { valid: true }, { http: 404, checkedAt: t("2026-12-23T00:00:00Z") }, { http: 404 });
  assert.equal(v.registry_status, "free");
  assert.equal(v.punctuation_twin, "zerokeyutils");
  assert.equal(v.twin_status, "free");
  assert.equal(v.publishable_likely, true);
  assert.equal(v.checked_at, "2026-12-23T00:00:00Z");
});

test("buildVerdict: registry free + twin taken => publishable_likely false (similarity filter)", () => {
  // "react-dom" is free-ish on registry here; its twin "reactdom" is taken => not publishable
  const v = buildVerdict("react-dom", { valid: true }, { http: 404 }, { http: 200 }, "reactdom");
  assert.equal(v.registry_status, "free");
  assert.equal(v.punctuation_twin, "reactdom");
  assert.equal(v.twin_status, "taken");
  assert.equal(v.publishable_likely, false);
});

test("buildVerdict: registry taken => not publishable regardless of twin", () => {
  const v = buildVerdict("npm-name-cli", { valid: true }, { http: 200 }, { http: 404 });
  assert.equal(v.registry_status, "taken");
  assert.equal(v.publishable_likely, false);
});

test("buildVerdict: taken name carries latest_version + modified_at from the packument", () => {
  const packument = {
    "dist-tags": { latest: "2.1.0" },
    time: { created: "2015-01-01T00:00:00Z", modified: "2020-01-01T00:00:00Z", "2.1.0": "2023-06-01T00:00:00Z", "2.0.0": "2021-01-01T00:00:00Z" },
  };
  const v = buildVerdict("npm-name-cli", { valid: true }, { http: 200, bodyJson: packument }, { http: 404 });
  assert.equal(v.latest_version, "2.1.0");
  assert.equal(v.modified_at, "2023-06-01T00:00:00Z");
});

test("latestInfo: max-of-time fallback when no dist-tags.latest; null on junk", () => {
  const info = latestInfo({ time: { "1.0.0": "2020-01-01T00:00:00Z", "1.2.0": "2022-03-01T00:00:00Z", modified: "2023-01-01T00:00:00Z" } });
  assert.equal(info.latest_version, null);
  assert.equal(info.modified_at, "2022-03-01T00:00:00Z");
  assert.equal(latestInfo(null), null);
  assert.equal(latestInfo({}), null);
});

test("summarizeVerdict: compact projection covers verdicts + taken extras", () => {
  const free = summarizeVerdict({ name: "abc", valid: true, registry_status: "free", publishable_likely: true, punctuation_twin: null, twin_status: "same-as-input", checked_at: "2026-12-23T00:00:00Z" });
  assert.deepEqual(free.verdict, "free");
  assert.equal(free.reason, undefined);
  const twinTaken = summarizeVerdict({ name: "react-dom", valid: true, registry_status: "free", publishable_likely: false, punctuation_twin: "reactdom", twin_status: "taken" });
  assert.equal(twinTaken.verdict, "free-but-twin-taken");
  const taken = summarizeVerdict({ name: "left-pad", valid: true, registry_status: "taken", publishable_likely: false, punctuation_twin: null, twin_status: "same-as-input", latest_version: "1.3.0", checked_at: "2026-12-23T00:00:00Z" });
  assert.equal(taken.verdict, "taken");
  assert.equal(taken.latest_version, "1.3.0");
  const invalid = summarizeVerdict({ name: "BAD", valid: false, invalid_reason: "name must be lowercase" });
  assert.equal(invalid.verdict, "invalid");
  assert.equal(invalid.reason, "name must be lowercase");
});

test("buildVerdict: no twin (plain name) => twin_status same-as-input, publishable on free", () => {
  const v = buildVerdict("plainname", { valid: true }, { http: 404 }, null);
  assert.equal(v.punctuation_twin, null);
  assert.equal(v.twin_status, "same-as-input");
  assert.equal(v.publishable_likely, true);
});

test("buildVerdict: invalid name => valid false, invalid_reason set, nothing probed", () => {
  const v = buildVerdict("BAD", { valid: false, reason: "name must be lowercase" }, { http: 404 }, null);
  assert.equal(v.valid, false);
  assert.equal(v.invalid_reason, "name must be lowercase");
  assert.equal(v.publishable_likely, false);
});

// --- Registry probe with injected fetch ------------------------------------------

test("probeRegistry: 200 and 404 with JSON body; UA sent; non-JSON 404 => fake-404 guard", async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, ua: opts.headers["user-agent"] });
    if (url.endsWith("/zerokey-utils")) {
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    }
    if (url.endsWith("/react-dom")) {
      return new Response(JSON.stringify({ _id: "react-dom", name: "react-dom" }), { status: 200 });
    }
    return new Response("<html>nothing here yet</html>", { status: 404 }); // CF fake-404
  };
  const free = await probeRegistry("zerokey-utils", fakeFetch);
  assert.equal(free.http, 404);
  const taken = await probeRegistry("react-dom", fakeFetch);
  assert.equal(taken.http, 200);
  assert.equal(taken.bodyJson.name, "react-dom");
  const fake = await probeRegistry("whatever", fakeFetch);
  assert.equal(fake.error, "registry_404_not_json"); // fake-404 never reads as free
  assert.match(calls[0].ua, new RegExp(`npm-name-probe/${CONFIG.version.replace(/\./g, "\\.")}`)); // UA always sent (K-0165), pinned to CONFIG
});

// --- Handler-level ----------------------------------------------------------------

const mk = (path, method = "GET") => new Request("https://npm-name-probe.example" + path, { method });

function regFetch(map) {
  return async (url) => {
    const name = decodeURIComponent(url.replace("https://registry.npmjs.org/", ""));
    if (name in map) {
      const s = map[name];
      return new Response(JSON.stringify(s.body ?? { error: "Not found" }), { status: s.http });
    }
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  };
}

test("handler: /version + /health JSON with support note (K-0295 surface)", async () => {
  const v = await fetchHandler(mk("/version"));
  const vj = await v.json();
  assert.equal(v.status, 200);
  assert.equal(vj.version, CONFIG.version);
  assert.match(vj.support, /0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6/);
  const h = await (await fetchHandler(mk("/health"))).json();
  assert.equal(h.ok, true);
});

test("handler: landing page is HTML with funding footer", async () => {
  const r = await fetchHandler(mk("/"));
  assert.equal(r.headers.get("Content-Type").startsWith("text/html"), true);
  const text = await r.text();
  assert.match(text, /0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6/);
  assert.match(text, /npm-name-probe/);
});

test("handler: /check free name => publishable_likely true (two registry calls: name + twin)", async () => {
  const seen = [];
  const f = async (url, opts) => {
    seen.push(url);
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  };
  const r = await fetchHandler(mk("/check?name=zerokey-utils"), null, null, f);
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(j.ok, true);
  assert.equal(j.registry_status, "free");
  assert.equal(j.publishable_likely, true);
  assert.equal(seen.length, 2); // name + twin, one each (K-0165 low-request discipline)
});

test("handler: /check taken name with taken twin => publishable_likely false", async () => {
  // "react-dom" free on registry, twin "reactdom" taken => similarity filter blocks publish
  const f = regFetch({
    "react-dom": { http: 404 },                              // free on registry...
    "reactdom": { http: 200, body: { _id: "reactdom" } },    // ...but twin taken
  });
  const r = await fetchHandler(mk("/check?name=react-dom"), null, null, f);
  const j = await r.json();
  assert.equal(j.registry_status, "free");
  assert.equal(j.twin_status, "taken");
  assert.equal(j.publishable_likely, false);
});

test("handler: /check?summary=1 => compact verdict, same request discipline", async () => {
  let calls = 0;
  const f = async () => { calls++; return new Response(JSON.stringify({ error: "Not found" }), { status: 404 }); };
  const r = await fetchHandler(mk("/check?name=zerokey-utils&summary=1"), null, null, f);
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(j.summary, true);
  assert.equal(j.verdict, "free");
  assert.equal(j.publishable_likely, true);
  assert.equal(j.twin, "zerokeyutils");
  assert.equal(j.note, undefined); // compact mode trims the long note
  assert.equal(calls, 2); // still exactly name + twin
});

test("handler: /check taken name => full verdict carries latest_version; summary=1 carries verdict taken", async () => {
  const packument = { "dist-tags": { latest: "3.0.1" }, time: { "3.0.1": "2024-02-01T00:00:00Z" } };
  const f = regFetch({ "left-pad": { http: 200, body: packument }, "leftpad": { http: 200, body: packument } });
  const full = await (await fetchHandler(mk("/check?name=left-pad"), null, null, f)).json();
  assert.equal(full.registry_status, "taken");
  assert.equal(full.latest_version, "3.0.1");
  assert.equal(full.modified_at, "2024-02-01T00:00:00Z");
  const s = await (await fetchHandler(mk("/check?name=left-pad&summary=1"), null, null, f)).json();
  assert.equal(s.verdict, "taken");
  assert.equal(s.latest_version, "3.0.1");
});

test("handler: /check?summary=2 => honest 400 bad_summary, no registry call", async () => {
  let calls = 0;
  const f = async () => { calls++; return new Response("{}", { status: 200 }); };
  const r = await fetchHandler(mk("/check?name=abc&summary=2"), null, null, f);
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.error, "bad_summary");
  assert.equal(calls, 0);
});

test("handler: /check invalid name => 400 JSON with reason, no registry call", async () => {
  let calls = 0;
  const f = async () => { calls++; return new Response("{}", { status: 200 }); };
  const r = await fetchHandler(mk("/check?name=Bad+Name"), null, null, f);
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.error, "invalid_name");
  assert.ok(j.reason);
  assert.equal(calls, 0);
});

test("handler: /check missing name => 400", async () => {
  const r = await fetchHandler(mk("/check"), null, null, regFetch({}));
  assert.equal(r.status, 400);
});

test("handler: registry unreachable (500) => 502 JSON, never a false verdict", async () => {
  const f = async () => new Response("boom", { status: 500 });
  const r = await fetchHandler(mk("/check?name=somename"), null, null, f);
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.equal(j.error, "registry_unreachable");
});

test("handler: twin probe failure degrades to not-probed, main verdict still returned", async () => {
  let n = 0;
  const f = async () => {
    n++;
    if (n === 1) return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    throw new Error("twin fetch exploded");
  };
  const r = await fetchHandler(mk("/check?name=my-tool"), null, null, f);
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(j.registry_status, "free");
  assert.equal(j.twin_status, "not-probed");
  assert.equal(j.publishable_likely, false); // conservative: unknown twin => not likely
});

test("handler: /check POST => 405; unknown route => 404 advertising routes", async () => {
  const p = await fetchHandler(mk("/check?name=x", "POST"));
  assert.equal(p.status, 405);
  const nf = await fetchHandler(mk("/nope"));
  assert.equal(nf.status, 404);
  const nj = await nf.json();
  assert.ok(Array.isArray(nj.routes));
});

test("self-pin: CONFIG.version matches the /version route output and K-0295 support note present", async () => {
  const vj = await (await fetchHandler(mk("/version"))).json();
  assert.equal(vj.version, "1.1.0"); // C-1087 pin: leaf self-pin bump
  assert.equal(vj.service, "npm-name-probe");
  assert.match(CONFIG.support, /0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6/);
});