// k6 load test API admin (management API :4000) — endpoint yang direfactor ke struktur berlapis:
// /api/applications, /api/identity-providers, /api/email-domains.
//
// Skenario (SCENARIO=all atau dipisah koma):
//   app_read      GET list aplikasi + detail (detail memanggil Hydra getClient) + history
//   idp_read      GET list identity provider + detail + list email domain
//   domain_write  POST/PUT/DELETE email domain (transaksi DB + audit)
//   app_write     POST aplikasi SPA (buat client di Hydra) -> PUT (update Hydra + DB) -> DELETE
//
// Butuh session admin: lihat scripts/loadtest/README.md bagian "API admin".
// Data yang dibuat diberi awalan "LT " / "lt-" dan dihapus di iterasi yang sama (sisa dibersihkan di teardown).
import http from "k6/http";
import exec from "k6/execution";
import { check, fail } from "k6";
import { Counter } from "k6/metrics";

const env = (k, d) => (__ENV[k] !== undefined && __ENV[k] !== "" ? __ENV[k] : d);
const num = (k, d) => Number(env(k, d));

const API = env("API", "http://localhost:4000").replace(/\/$/, "");
const SESSION = JSON.parse(open(env("SESSION_FILE", "./results/admin-session.json")));
const SCALE = num("SCALE", 1);
const MAX_VUS = num("MAX_VUS", 300);
const LABEL = env("LABEL", "admin");

const PEAK = {
  app_read: num("RPS_APP_READ", 60),
  idp_read: num("RPS_IDP_READ", 60),
  domain_write: num("RPS_DOMAIN_WRITE", 20),
  app_write: num("RPS_APP_WRITE", 4),
};
const requested =
  env("SCENARIO", "all") === "all"
    ? Object.keys(PEAK)
    : env("SCENARIO", "all")
        .split(",")
        .map((s) => s.trim());
for (const n of requested) if (!PEAK[n]) throw new Error(`SCENARIO tidak dikenal: ${n}`);
const ACTIVE = requested;

const PROFILES = {
  smoke: [{ ramp: "5s", hold: "25s", pct: 5 }],
  // Beban tetap di bawah titik jenuh: untuk membandingkan biaya CPU per request antar versi.
  steady: [{ ramp: "5s", hold: "60s", pct: 25 }],
  stress: [10, 25, 50, 75, 100, 150, 200].map((pct) => ({ ramp: "5s", hold: "35s", pct })),
};
const PROFILE = env("PROFILE", "stress");
const STEPS = PROFILES[PROFILE];
if (!STEPS) throw new Error(`PROFILE tidak dikenal: ${PROFILE}`);
const seconds = (d) => Number(d.slice(0, -1)) * { s: 1, m: 60 }[d.slice(-1)];
const STEP_ENDS = STEPS.reduce((acc, s) => acc.concat([(acc.length ? acc[acc.length - 1] : 0) + seconds(s.ramp) + seconds(s.hold)]), []);

function scenarioConfig(name) {
  const peak = PEAK[name] * SCALE;
  const rate = (pct) => Math.max(1, Math.round((peak * pct) / 100));
  const stages = [];
  for (const s of STEPS) stages.push({ duration: s.ramp, target: rate(s.pct) }, { duration: s.hold, target: rate(s.pct) });
  stages.push({ duration: "5s", target: 0 });
  return {
    executor: "ramping-arrival-rate",
    exec: name,
    startRate: 1,
    timeUnit: "1s",
    preAllocatedVUs: Math.min(MAX_VUS, Math.max(5, rate(STEPS[0].pct) * 2)),
    maxVUs: MAX_VUS,
    stages,
    tags: { scenario: name },
  };
}

const thresholds = { http_req_failed: ["rate>=0"], dropped_iterations: ["count>=0"] };
for (const name of ACTIVE) {
  for (let i = 0; i < STEPS.length; i++) {
    thresholds[`http_req_duration{scenario:${name},step:${i + 1}}`] = ["p(95)>=0"];
    thresholds[`http_req_failed{scenario:${name},step:${i + 1}}`] = ["rate>=0"];
    thresholds[`iterations{scenario:${name},step:${i + 1}}`] = ["count>=0"];
  }
}

export const options = {
  scenarios: Object.fromEntries(ACTIVE.map((n) => [n, scenarioConfig(n)])),
  thresholds,
  summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max"],
  userAgent: "thermis-k6-admin-loadtest",
};

const rateLimited = new Counter("rate_limited_429");

const readHeaders = { cookie: `${SESSION.cookieName}=${SESSION.token}` };
const writeHeaders = { ...readHeaders, "x-csrf-token": SESSION.csrf, origin: SESSION.origin, "content-type": "application/json" };
const get = (path, name) => http.get(`${API}${path}`, { headers: readHeaders, tags: { name } });
const send = (method, path, body, name) =>
  http.request(method, `${API}${path}`, body === null ? null : JSON.stringify(body), { headers: writeHeaders, tags: { name } });

function tagStep() {
  const elapsed = exec.instance.currentTestRunDuration / 1000;
  let step = STEP_ENDS.findIndex((end) => elapsed < end);
  if (step === -1) step = STEPS.length - 1;
  exec.vu.metrics.tags.step = String(step + 1);
}

function ok(res, status, label) {
  if (res.status === 429) rateLimited.add(1);
  const passed = check(res, { [`${label} ${status}`]: (r) => r.status === status });
  if (!passed && __ENV.DEBUG === "1") console.warn(`${label} -> ${res.status} ${String(res.body ?? "").slice(0, 300)}`);
  return passed;
}

const rand = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`;
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

// ───────────────────────────── setup / teardown ─────────────────────────────

export function setup() {
  const apps = get("/api/applications?page=1&pageSize=50", "setup");
  if (apps.status !== 200)
    fail(`GET /api/applications -> ${apps.status} ${apps.body}. Session admin tidak valid? Buat ulang admin-session.json.`);
  const providers = get("/api/identity-providers", "setup").json();
  const local = providers.find((p) => p.type === "LOCAL");
  const federated = providers.find((p) => p.type !== "LOCAL");
  const data = {
    appIds: apps.json("items").map((a) => a.id),
    providerIds: providers.map((p) => p.id),
    localProviderId: local ? local.id : null,
    federatedProviderId: federated ? federated.id : null,
  };
  if (!data.appIds.length) fail("Belum ada aplikasi untuk dibaca.");
  if (ACTIVE.includes("app_write") && !data.localProviderId) fail("Provider LOCAL tidak ditemukan (dibutuhkan app_write).");
  if (ACTIVE.includes("domain_write") && !data.federatedProviderId)
    fail("Tidak ada provider non-LOCAL untuk email domain (dibutuhkan domain_write).");
  console.log(
    `[setup] ${LABEL}: ${API} profile=${PROFILE} skenario=${ACTIVE.join(",")} apps=${data.appIds.length} providers=${data.providerIds.length}`,
  );
  return data;
}

export function teardown() {
  const apps = get("/api/applications?page=1&pageSize=100&q=LT%20", "teardown");
  for (const a of apps.status === 200 ? apps.json("items") : [])
    if (a.name.startsWith("LT ")) send("DELETE", `/api/applications/${a.id}`, null, "teardown");
  const domains = get("/api/email-domains", "teardown");
  for (const d of domains.status === 200 ? domains.json() : [])
    if (d.domain.startsWith("lt-")) send("DELETE", `/api/email-domains/${d.id}`, null, "teardown");
}

// ───────────────────────────── skenario ─────────────────────────────

export function app_read(data) {
  tagStep();
  ok(get("/api/applications?page=1&pageSize=20", "GET applications"), 200, "list applications");
  const id = pick(data.appIds);
  ok(get(`/api/applications/${id}`, "GET applications/:id"), 200, "application detail");
  ok(get(`/api/applications/${id}/history`, "GET applications/:id/history"), 200, "application history");
}

export function idp_read(data) {
  tagStep();
  ok(get("/api/identity-providers", "GET identity-providers"), 200, "list providers");
  ok(get(`/api/identity-providers/${pick(data.providerIds)}`, "GET identity-providers/:id"), 200, "provider detail");
  ok(get("/api/email-domains", "GET email-domains"), 200, "list email domains");
}

export function domain_write(data) {
  tagStep();
  const domain = `lt-${rand()}.example.com`;
  const created = send(
    "POST",
    "/api/email-domains",
    { domain, providerId: data.federatedProviderId, isActive: true },
    "POST email-domains",
  );
  if (!ok(created, 201, "create domain")) return;
  const id = created.json("id");
  ok(
    send(
      "PUT",
      `/api/email-domains/${id}`,
      { domain, providerId: data.federatedProviderId, isActive: false, description: "load test" },
      "PUT email-domains/:id",
    ),
    200,
    "update domain",
  );
  ok(send("DELETE", `/api/email-domains/${id}`, null, "DELETE email-domains/:id"), 204, "delete domain");
}

function spaApp(name, localProviderId) {
  return {
    general: { name, type: "SPA", owner: "Load test", businessDomain: "Load test", environment: "DEVELOPMENT" },
    oauth: {
      tokenEndpointAuthMethod: "none",
      grantTypes: ["authorization_code", "refresh_token"],
      redirectUris: ["https://lt.example.com/callback"],
      postLogoutRedirectUris: ["https://lt.example.com/"],
      allowedCorsOrigins: ["https://lt.example.com"],
      scopes: ["openid", "profile", "offline_access"],
      requireConsent: false,
      requirePkce: true,
    },
    identityProviders: { providerIds: [localProviderId], defaultProviderId: localProviderId },
    token: { claims: [] },
  };
}

export function app_write(data) {
  tagStep();
  const name = `LT ${rand()}`;
  const created = send("POST", "/api/applications", spaApp(name, data.localProviderId), "POST applications");
  if (!ok(created, 201, "create application")) return;
  const id = created.json("application.id");
  const version = created.json("application.version");
  const body = spaApp(`${name} upd`, data.localProviderId);
  body.oauth.redirectUris.push("https://lt.example.com/cb2");
  ok(send("PUT", `/api/applications/${id}`, { ...body, version }, "PUT applications/:id"), 200, "update application");
  ok(send("DELETE", `/api/applications/${id}`, null, "DELETE applications/:id"), 204, "delete application");
}

// ───────────────────────────── ringkasan ─────────────────────────────

export function handleSummary(data) {
  const m = data.metrics;
  const val = (key, stat) => (m[key] && m[key].values[stat] !== undefined ? m[key].values[stat] : null);
  const ms = (v) => (v === null ? "-".padStart(8) : `${v.toFixed(0)}ms`.padStart(8));
  const pct = (v) => (v === null ? "-".padStart(8) : `${(v * 100).toFixed(2)}%`.padStart(8));
  const durations = STEPS.map((s) => seconds(s.ramp) + seconds(s.hold));
  const lines = ["", `══════ ${LABEL}: per step (iterasi/detik; p95/p99 per request HTTP) ══════`];
  for (const name of ACTIVE) {
    lines.push("", `▶ ${name}`, "  step   target   aktual/s      p95     p99   error");
    STEPS.forEach((s, i) => {
      const step = i + 1;
      const iters = val(`iterations{scenario:${name},step:${step}}`, "count");
      lines.push(
        `  ${String(step).padStart(4)} ${String(Math.max(1, Math.round((PEAK[name] * SCALE * s.pct) / 100))).padStart(8)} ${(iters === null ? "-" : (iters / durations[i]).toFixed(1)).padStart(10)} ` +
          `${ms(val(`http_req_duration{scenario:${name},step:${step}}`, "p(95)"))}${ms(val(`http_req_duration{scenario:${name},step:${step}}`, "p(99)"))}${pct(val(`http_req_failed{scenario:${name},step:${step}}`, "rate"))}`,
      );
    });
  }
  lines.push(
    "",
    `  checks            : ${((val("checks", "rate") ?? 0) * 100).toFixed(2)}% lolos`,
    `  http_req_failed   : ${pct(val("http_req_failed", "rate")).trim()}`,
    `  dropped_iterations: ${val("dropped_iterations", "count") ?? 0}`,
    `  rate_limited_429  : ${val("rate_limited_429", "count") ?? 0}`,
    "",
  );
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const out = env("OUT_DIR", "scripts/loadtest/results");
  return {
    stdout: lines.join("\n"),
    [`${out}/admin-${LABEL}-${PROFILE}-${stamp}.json`]: JSON.stringify(data, null, 2),
    [`${out}/admin-${LABEL}-${PROFILE}-${stamp}.txt`]: lines.join("\n"),
  };
}
