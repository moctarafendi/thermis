// k6 load test Thermis (gateway OIDC :4444 -> Hydra -> login app :3001 -> API :4000/:4001 -> Postgres).
//
// Tujuan: mencari bottleneck. Setiap skenario menaikkan RPS bertahap (open model / arrival rate),
// sehingga di ringkasan akhir terlihat p95 & error rate per "step" per skenario: step pertama yang
// p95-nya melonjak atau error-nya naik = titik jenuh (knee) endpoint itu.
//
// Skenario (SCENARIO=all atau daftar dipisah koma):
//   discovery  GET  /.well-known/openid-configuration + jwks      gateway -> Hydra public
//   health     GET  :4000/health/ready                            API -> Postgres + Hydra admin
//   token      POST /connect/token (client_credentials)           gateway -> Hydra (hash secret) -> token hook API -> Postgres (UPSERT stat)
//              POST /connect/introspect (INTROSPECT=1)            gateway -> Hydra admin x2
//   authorize  GET  /connect/authorize (PKCE) -> /login page      gateway -> Hydra (buat login flow di DB) -> login app -> Hydra admin + API login-context -> Postgres
//   auth_code  login penuh: authorize (PKCE) -> terima login & consent lewat Hydra admin API (yang
//              di produksi dikerjakan login app) -> POST /connect/token (authorization_code)
//              -> access + refresh + ID token. Token hook API ikut berjalan.
//   refresh    POST /connect/token (refresh_token). Tiap VU login sekali (bootstrap), lalu memakai
//              refresh token TERBARU miliknya terus-menerus (Hydra merotasi refresh token; token lama
//              yang dipakai ulang mencabut seluruh rantai). Rantai putus -> VU login ulang.
//   resource   POST /connect/introspect + GET /connect/userinfo dengan token yang SAMA berulang kali
//              (seperti resource server yang memeriksa token user di setiap request API). Setup
//              login TOKEN_POOL kali; tiap iterasi memakai salah satu token itu. Untuk mengukur
//              TOKEN_CACHE gateway (off / memory / store).
//
// auth_code/refresh butuh client dengan grant authorization_code + refresh_token + scope
// offline_access: CODE_CLIENT_ID/CODE_CLIENT_SECRET/CODE_REDIRECT_URI, ATAU SESSION_FILE (session
// admin dari admin-session.mts) agar setup mendaftarkan aplikasi uji sementara lewat API Thermis
// (dihapus lagi di teardown). HYDRA_ADMIN (default http://127.0.0.1:4445) harus terjangkau: hanya
// untuk lingkungan uji, admin API Hydra tidak pernah dibuka ke publik.
//
// Profil (PROFILE): smoke | load | stress (default) | spike | soak
// Lihat scripts/loadtest/README.md untuk cara menjalankan.

import http from "k6/http";
import exec from "k6/execution";
import { check, fail } from "k6";
import { Trend, Rate, Counter } from "k6/metrics";
import { sha256 } from "k6/crypto";
import encoding from "k6/encoding";

// ───────────────────────────── konfigurasi ─────────────────────────────

const env = (k, d) => (__ENV[k] !== undefined && __ENV[k] !== "" ? __ENV[k] : d);
const num = (k, d) => Number(env(k, d));

const GATEWAY = env("GATEWAY", "http://localhost:4444").replace(/\/$/, "");
const API = env("API", "http://localhost:4000").replace(/\/$/, "");
const AUTH = env("AUTH", "http://localhost:3001").replace(/\/$/, "");
const PROFILE = env("PROFILE", "stress");
const SCALE = num("SCALE", 1); // kalikan semua target RPS
const MAX_VUS = num("MAX_VUS", 400);
// refresh: each VU logs in once (bootstrap) and then refreshes its own chain. Capping its VUs keeps a
// slow server from causing a storm of new logins (k6 would add VUs, each starting with a full login).
const REFRESH_MAX_VUS = num("REFRESH_MAX_VUS", 100);

const CC_CLIENT_ID = env("CC_CLIENT_ID", "");
const CC_CLIENT_SECRET = env("CC_CLIENT_SECRET", "");
const CC_SCOPE = env("CC_SCOPE", "");
const INTROSPECT = env("INTROSPECT", "1") === "1";

const SPA_CLIENT_ID = env("SPA_CLIENT_ID", "");
const SPA_REDIRECT_URI = env("SPA_REDIRECT_URI", "http://localhost:5174/callback");
const SPA_SCOPE = env("SPA_SCOPE", "openid profile email");

const HYDRA_ADMIN = env("HYDRA_ADMIN", "http://127.0.0.1:4445").replace(/\/$/, "");
const CODE_SCOPE = env("CODE_SCOPE", "openid profile email offline_access");
const CODE_REDIRECT_URI = env("CODE_REDIRECT_URI", "https://loadtest.thermis.test/callback");
const SESSION_FILE = env("SESSION_FILE", "");
const SESSION = SESSION_FILE ? JSON.parse(open(SESSION_FILE)) : null;
const CODE_CLIENT = env("CODE_CLIENT_ID", "")
  ? { clientId: env("CODE_CLIENT_ID", ""), clientSecret: env("CODE_CLIENT_SECRET", ""), appId: null }
  : null;

// Target RPS puncak (100%) per skenario; override dengan RPS_<NAMA>, mis. RPS_TOKEN=200.
const PEAK = {
  discovery: num("RPS_DISCOVERY", 200),
  health: num("RPS_HEALTH", 50),
  token: num("RPS_TOKEN", 80),
  authorize: num("RPS_AUTHORIZE", 40),
  auth_code: num("RPS_AUTH_CODE", 20),
  refresh: num("RPS_REFRESH", 60),
  resource: num("RPS_RESOURCE", 200),
};
const TOKEN_POOL = num("TOKEN_POOL", 50);

// Skenario yang butuh client terdaftar dilewati otomatis bila kredensialnya tidak diisi.
const REQUIREMENTS = {
  token: CC_CLIENT_ID && CC_CLIENT_SECRET ? null : "CC_CLIENT_ID / CC_CLIENT_SECRET kosong",
  authorize: SPA_CLIENT_ID ? null : "SPA_CLIENT_ID kosong",
  auth_code: CODE_CLIENT || SESSION ? null : "CODE_CLIENT_ID/CODE_CLIENT_SECRET atau SESSION_FILE kosong",
  refresh: CODE_CLIENT || SESSION ? null : "CODE_CLIENT_ID/CODE_CLIENT_SECRET atau SESSION_FILE kosong",
  resource: CODE_CLIENT || SESSION ? null : "CODE_CLIENT_ID/CODE_CLIENT_SECRET atau SESSION_FILE kosong",
};

const requested =
  env("SCENARIO", "all") === "all"
    ? Object.keys(PEAK)
    : env("SCENARIO", "all")
        .split(",")
        .map((s) => s.trim());
const ACTIVE = requested.filter((name) => {
  if (!PEAK[name]) throw new Error(`SCENARIO tidak dikenal: ${name} (pilihan: ${Object.keys(PEAK).join(", ")}, all)`);
  if (REQUIREMENTS[name]) {
    console.warn(`[skip] skenario '${name}': ${REQUIREMENTS[name]}`);
    return false;
  }
  return true;
});
if (ACTIVE.length === 0) throw new Error("Tidak ada skenario yang bisa dijalankan.");

// Profil = daftar step { ramp, hold, pct }: naik ke pct% dari PEAK selama `ramp`, tahan selama `hold`.
const PROFILES = {
  smoke: [{ ramp: "5s", hold: "25s", pct: 2 }],
  load: [{ ramp: "1m", hold: "5m", pct: 60 }],
  stress: [
    { ramp: "10s", hold: "50s", pct: 10 },
    { ramp: "10s", hold: "50s", pct: 25 },
    { ramp: "10s", hold: "50s", pct: 50 },
    { ramp: "10s", hold: "50s", pct: 75 },
    { ramp: "10s", hold: "50s", pct: 100 },
    { ramp: "10s", hold: "50s", pct: 150 },
    { ramp: "10s", hold: "50s", pct: 200 },
  ],
  spike: [
    { ramp: "10s", hold: "50s", pct: 10 },
    { ramp: "5s", hold: "55s", pct: 200 },
    { ramp: "5s", hold: "55s", pct: 10 },
  ],
  soak: [{ ramp: "2m", hold: env("SOAK_DURATION", "30m"), pct: 60 }],
};
const STEPS = PROFILES[PROFILE];
if (!STEPS) throw new Error(`PROFILE tidak dikenal: ${PROFILE} (pilihan: ${Object.keys(PROFILES).join(", ")})`);

const seconds = (d) => {
  const m = /^(\d+)(s|m|h)$/.exec(d);
  if (!m) throw new Error(`durasi tidak valid: ${d}`);
  return Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2]];
};
// Batas akhir (detik sejak mulai) setiap step, untuk memberi tag `step` pada setiap request.
const STEP_ENDS = STEPS.reduce((acc, s) => acc.concat([(acc.length ? acc[acc.length - 1] : 0) + seconds(s.ramp) + seconds(s.hold)]), []);

function scenarioConfig(name) {
  const peak = PEAK[name] * SCALE;
  const rate = (pct) => Math.max(1, Math.round((peak * pct) / 100));
  const stages = [];
  for (const s of STEPS) stages.push({ duration: s.ramp, target: rate(s.pct) }, { duration: s.hold, target: rate(s.pct) });
  stages.push({ duration: "10s", target: 0 });
  return {
    executor: "ramping-arrival-rate",
    exec: name,
    startRate: Math.min(1, rate(STEPS[0].pct)),
    timeUnit: "1s",
    preAllocatedVUs: Math.min(name === "refresh" ? REFRESH_MAX_VUS : MAX_VUS, Math.max(5, rate(STEPS[0].pct) * 2)),
    maxVUs: name === "refresh" ? Math.min(MAX_VUS, REFRESH_MAX_VUS) : MAX_VUS,
    stages,
    tags: { scenario: name },
  };
}

// Threshold per skenario x step: selain sebagai batas, ini memaksa k6 menampilkan sub-metrik
// per step di ringkasan akhir (p95 & error rate tiap tingkat beban).
const thresholds = {
  http_req_failed: [
    { threshold: `rate<${env("MAX_ERROR_RATE", "0.05")}`, abortOnFail: env("ABORT_ON_FAIL", "1") === "1", delayAbortEval: "30s" },
  ],
  dropped_iterations: ["count>=0"],
};
for (const name of ACTIVE) {
  thresholds[`http_req_duration{scenario:${name}}`] = [`p(95)<${env("P95_MS", "1000")}`];
  for (let i = 0; i < STEPS.length; i++) {
    thresholds[`http_req_duration{scenario:${name},step:${i + 1}}`] = ["p(95)>=0"];
    thresholds[`http_req_failed{scenario:${name},step:${i + 1}}`] = ["rate>=0"];
    thresholds[`iterations{scenario:${name},step:${i + 1}}`] = ["count>=0"];
    if (name === "refresh") thresholds[`hop_token_refresh{step:${i + 1}}`] = ["p(95)>=0"];
  }
}

export const options = {
  scenarios: Object.fromEntries(ACTIVE.map((n) => [n, scenarioConfig(n)])),
  thresholds,
  summaryTrendStats: ["avg", "med", "p(90)", "p(95)", "p(99)", "max", "count"],
  discardResponseBodies: false,
  noConnectionReuse: false,
  userAgent: "thermis-k6-loadtest",
};

// ───────────────────────────── metrik tambahan ─────────────────────────────

const hop = {
  discovery: new Trend("hop_discovery", true),
  jwks: new Trend("hop_jwks", true),
  health: new Trend("hop_health_ready", true),
  token: new Trend("hop_token_client_credentials", true),
  introspect: new Trend("hop_introspect", true),
  authorize: new Trend("hop_authorize_gateway_hydra", true),
  login: new Trend("hop_login_page_auth_app", true),
  codeAuthorize: new Trend("hop_code_authorize_redirects", true),
  adminAccept: new Trend("hop_admin_accept_login_consent", true),
  codeExchange: new Trend("hop_token_authorization_code", true),
  refresh: new Trend("hop_token_refresh", true),
  resourceIntrospect: new Trend("hop_resource_introspect", true),
  userinfo: new Trend("hop_userinfo", true),
};
const refreshBootstrap = new Counter("refresh_bootstrap_logins");
const refreshChainLost = new Counter("refresh_chain_lost");
const flowFailed = new Rate("flow_failed");
const rateLimited = new Counter("rate_limited_429");

// Seconds since the scenarios started. exec.instance.currentTestRunDuration also counts setup(), which
// can take tens of seconds (token pool, refresh bootstrap) and would shift every step boundary.
function tagStep(data) {
  const elapsed = data && data.startedAt ? (Date.now() - data.startedAt) / 1000 : exec.instance.currentTestRunDuration / 1000;
  let step = STEP_ENDS.findIndex((end) => elapsed < end);
  if (step === -1) step = STEPS.length - 1; // fase ramp-down dihitung ke step terakhir
  exec.vu.metrics.tags.step = String(step + 1);
}

function observe(res, trend, okStatus, label) {
  trend.add(res.timings.duration);
  if (res.status === 429) rateLimited.add(1, { endpoint: label });
  const ok = check(res, { [`${label} status ${okStatus}`]: (r) => r.status === okStatus });
  if (!ok && __ENV.DEBUG === "1") console.warn(`${label} -> ${res.status} ${String(res.body ?? "").slice(0, 200)}`);
  return ok;
}

// ───────────────────────────── setup ─────────────────────────────

export function setup() {
  const disc = http.get(`${GATEWAY}/.well-known/openid-configuration`, { tags: { name: "setup" } });
  if (disc.status !== 200) fail(`Gateway ${GATEWAY} tidak siap (discovery -> ${disc.status}). Jalankan hydra-local.sh + yarn dev:gateway.`);
  if (ACTIVE.includes("health") || ACTIVE.includes("authorize") || ACTIVE.includes("token")) {
    const h = http.get(`${API}/health/ready`, { tags: { name: "setup" } });
    if (h.status !== 200) console.warn(`[setup] ${API}/health/ready -> ${h.status} ${h.body}`);
  }
  if (ACTIVE.includes("token")) {
    const t = clientCredentials({ name: "setup" });
    if (t.status !== 200)
      fail(`client_credentials gagal (${t.status}): ${t.body}. Pastikan app bertipe WEB/M2M dengan grant client_credentials.`);
  }
  if (ACTIVE.includes("authorize")) {
    const r = startAuthorize(new http.CookieJar(), { name: "setup" });
    if (!r.ok) fail(`authorize gagal: ${r.reason}. Cek SPA_CLIENT_ID dan SPA_REDIRECT_URI (harus persis sama dengan di portal).`);
  }
  let code = null;
  const tokens = [];
  if (ACTIVE.includes("auth_code") || ACTIVE.includes("refresh") || ACTIVE.includes("resource")) {
    code = CODE_CLIENT ?? registerCodeClient();
    const t = loginFlow(code, `setup-${Date.now()}`, { name: "setup" });
    if (!t.ok) fail(`login authorization_code gagal: ${t.reason}`);
  }
  if (ACTIVE.includes("resource")) {
    for (let i = 0; i < TOKEN_POOL; i++) {
      const t = loginFlow(code, `loadtest-resource-${i}`, { name: "setup" });
      if (!t.ok) fail(`login untuk pool token gagal: ${t.reason}`);
      tokens.push(t.accessToken);
    }
    console.log(`[setup] pool token resource: ${tokens.length}`);
  }
  console.log(`[setup] profile=${PROFILE} scale=${SCALE} skenario=${ACTIVE.join(",")} step=${STEPS.map((s) => s.pct + "%").join(" → ")}`);
  console.log(`[setup] puncak RPS (100%): ${ACTIVE.map((n) => `${n}=${PEAK[n] * SCALE}`).join(", ")}`);
  return { code, tokens, startedAt: Date.now() };
}

export function teardown(data) {
  if (data && data.code && data.code.appId && SESSION) {
    const res = http.del(`${API}/api/applications/${data.code.appId}`, null, { headers: adminHeaders(), tags: { name: "teardown" } });
    console.log(`[teardown] aplikasi uji ${data.code.clientId} dihapus -> ${res.status}`);
  }
}

// ───────────────────────────── authorization_code & refresh_token ─────────────────────────────

const adminHeaders = () => ({
  cookie: `${SESSION.cookieName}=${SESSION.token}`,
  "x-csrf-token": SESSION.csrf,
  origin: SESSION.origin,
  "content-type": "application/json",
});

/** Registers a temporary WEB application through the Thermis API (so the token hook sees a real app). */
function registerCodeClient() {
  const h = { headers: adminHeaders(), tags: { name: "setup" } };
  const providers = http.get(`${API}/api/identity-providers`, h);
  if (providers.status !== 200)
    fail(`GET /api/identity-providers -> ${providers.status}. Session admin tidak valid? Buat ulang admin-session.json.`);
  const local = providers.json().find((p) => p.type === "LOCAL");
  if (!local) fail("Provider LOCAL tidak ditemukan.");
  const body = {
    general: {
      name: `LT code ${Date.now().toString(36)}`,
      type: "WEB",
      owner: "loadtest",
      businessDomain: "LoadTest",
      environment: "DEVELOPMENT",
    },
    oauth: {
      tokenEndpointAuthMethod: "client_secret_basic",
      grantTypes: ["authorization_code", "refresh_token"],
      redirectUris: [CODE_REDIRECT_URI],
      postLogoutRedirectUris: [],
      scopes: CODE_SCOPE.split(" "),
      requireConsent: true,
      requirePkce: true,
    },
    identityProviders: { providerIds: [local.id], defaultProviderId: local.id },
    token: { claims: [] },
  };
  const res = http.post(`${API}/api/applications`, JSON.stringify(body), h);
  if (res.status !== 201) fail(`daftar aplikasi uji gagal (${res.status}): ${res.body}`);
  console.log(`[setup] aplikasi uji ${res.json("clientId")} didaftarkan`);
  return { clientId: res.json("clientId"), clientSecret: res.json("clientSecret"), appId: res.json("application.id") };
}

const basicAuth = (c) => `Basic ${encoding.b64encode(`${encodeURIComponent(c.clientId)}:${encodeURIComponent(c.clientSecret)}`)}`;
const queryParam = (url, name) => {
  const m = new RegExp(`[?&]${name}=([^&#]*)`).exec(url || "");
  return m ? decodeURIComponent(m[1]) : null;
};
const locationOf = (res) => res.headers.Location ?? res.headers.location ?? "";

/** Hydra admin "accept" (what the login app does after a successful sign-in / consent). */
function accept(kind, challenge, body, tags) {
  const res = http.put(
    `${HYDRA_ADMIN}/admin/oauth2/auth/requests/${kind}/accept?${kind}_challenge=${encodeURIComponent(challenge)}`,
    JSON.stringify(body),
    {
      headers: { "content-type": "application/json" },
      tags: { name: `PUT hydra admin ${kind}/accept`, ...tags },
    },
  );
  hop.adminAccept.add(res.timings.duration);
  return res.status === 200 ? res.json("redirect_to") : null;
}

/**
 * Full authorization-code login as `subject`. Returns { ok, refreshToken } or { ok: false, reason }.
 * Every redirect is followed by hand so each hop is measured and nothing leaves the test stack.
 */
function loginFlow(client, subject, tags) {
  const jar = new http.CookieJar();
  const get = (url, name) => {
    const res = http.get(url, { redirects: 0, jar, tags: { name, ...tags } });
    hop.codeAuthorize.add(res.timings.duration);
    return res;
  };
  const verifier = randomString(64);
  const q = [
    ["response_type", "code"],
    ["client_id", client.clientId],
    ["redirect_uri", CODE_REDIRECT_URI],
    ["scope", CODE_SCOPE],
    ["state", randomString(24)],
    ["nonce", randomString(24)],
    ["code_challenge", sha256(verifier, "base64rawurl")],
    ["code_challenge_method", "S256"],
  ]
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");

  const a = get(`${GATEWAY}/connect/authorize?${q}`, "GET connect/authorize (code)");
  const loginChallenge = queryParam(locationOf(a), "login_challenge");
  if (!loginChallenge) return { ok: false, reason: `authorize -> ${a.status} ${locationOf(a) || String(a.body ?? "").slice(0, 200)}` };
  const afterLogin = accept("login", loginChallenge, { subject, remember: false }, tags);
  if (!afterLogin) return { ok: false, reason: "accept login gagal" };
  let next = get(afterLogin, "GET authorize (login_verifier)");
  let loc = locationOf(next);
  const consentChallenge = queryParam(loc, "consent_challenge");
  if (consentChallenge) {
    const afterConsent = accept(
      "consent",
      consentChallenge,
      { grant_scope: CODE_SCOPE.split(" "), remember: false, session: { id_token: { email: `${subject}@loadtest.thermis.test` } } },
      tags,
    );
    if (!afterConsent) return { ok: false, reason: "accept consent gagal" };
    next = get(afterConsent, "GET authorize (consent_verifier)");
    loc = locationOf(next);
  }
  const code = queryParam(loc, "code");
  if (!code) return { ok: false, reason: `tidak ada code di redirect: ${next.status} ${loc.slice(0, 200)}` };

  const t = http.post(
    `${GATEWAY}/connect/token`,
    { grant_type: "authorization_code", code, redirect_uri: CODE_REDIRECT_URI, code_verifier: verifier },
    {
      headers: { authorization: basicAuth(client) },
      tags: { name: "POST connect/token (authorization_code)", ...tags },
    },
  );
  hop.codeExchange.add(t.timings.duration);
  if (!check(t, { "authorization_code -> 200": (r) => r.status === 200 }))
    return { ok: false, reason: `token -> ${t.status} ${String(t.body ?? "").slice(0, 200)}` };
  const refreshToken = t.json("refresh_token");
  if (!check(t, { "authorization_code -> refresh_token": () => !!refreshToken && !!t.json("id_token") }))
    return { ok: false, reason: "token tanpa refresh_token/id_token" };
  return { ok: true, refreshToken, accessToken: t.json("access_token") };
}

export function auth_code(data) {
  tagStep(data);
  const r = loginFlow(data.code, `loadtest-user-${exec.vu.idInTest}`, {});
  if (!r.ok && __ENV.DEBUG === "1") console.warn(r.reason);
  flowFailed.add(!r.ok, { flow: "auth_code" });
}

// Per VU (module scope is per VU in k6): the newest refresh token of this VU's chain.
let myRefreshToken = null;

export function refresh(data) {
  tagStep(data);
  if (!myRefreshToken) {
    const r = loginFlow(data.code, `loadtest-refresh-${exec.vu.idInTest}`, { phase: "bootstrap" });
    refreshBootstrap.add(1);
    if (!r.ok) {
      if (__ENV.DEBUG === "1") console.warn(`bootstrap: ${r.reason}`);
      flowFailed.add(true, { flow: "refresh" });
      return;
    }
    myRefreshToken = r.refreshToken;
  }
  const res = http.post(
    `${GATEWAY}/connect/token`,
    { grant_type: "refresh_token", refresh_token: myRefreshToken },
    {
      headers: { authorization: basicAuth(data.code) },
      tags: { name: "POST connect/token (refresh_token)" },
    },
  );
  hop.refresh.add(res.timings.duration);
  const next = res.status === 200 ? res.json("refresh_token") : null;
  const ok = check(res, { "refresh_token -> 200 + new refresh token": () => !!next });
  if (ok) myRefreshToken = next;
  else {
    // Unknown whether Hydra rotated the token (e.g. timeout): start a new chain next time.
    if (__ENV.DEBUG === "1") console.warn(`refresh -> ${res.status} ${String(res.body ?? "").slice(0, 200)}`);
    myRefreshToken = null;
    refreshChainLost.add(1);
  }
  flowFailed.add(!ok, { flow: "refresh" });
}

// ───────────────────────────── skenario ─────────────────────────────

export function discovery(data) {
  tagStep(data);
  const res = http.get(`${GATEWAY}/.well-known/openid-configuration`, { tags: { name: "GET discovery" } });
  let ok = observe(res, hop.discovery, 200, "discovery");
  const jwksUri = ok ? res.json("jwks_uri") : `${GATEWAY}/.well-known/openid-configuration/jwks`;
  const jwks = http.get(jwksUri, { tags: { name: "GET jwks" } });
  ok = observe(jwks, hop.jwks, 200, "jwks") && ok;
  flowFailed.add(!ok, { flow: "discovery" });
}

export function health(data) {
  tagStep(data);
  const res = http.get(`${API}/health/ready`, { tags: { name: "GET health/ready" } });
  const ok = observe(res, hop.health, 200, "health");
  flowFailed.add(!ok, { flow: "health" });
}

function clientCredentials(tags) {
  const body = { grant_type: "client_credentials" };
  if (CC_SCOPE) body.scope = CC_SCOPE;
  return http.post(`${GATEWAY}/connect/token`, body, {
    headers: {
      authorization: `Basic ${encoding.b64encode(`${encodeURIComponent(CC_CLIENT_ID)}:${encodeURIComponent(CC_CLIENT_SECRET)}`)}`,
    },
    tags,
  });
}

export function token(data) {
  tagStep(data);
  const res = clientCredentials({ name: "POST connect/token" });
  let ok = observe(res, hop.token, 200, "token");
  if (ok && INTROSPECT) {
    const at = res.json("access_token");
    const intro = http.post(
      `${GATEWAY}/connect/introspect`,
      { token: at },
      {
        headers: { authorization: `Bearer ${at}` },
        tags: { name: "POST connect/introspect" },
      },
    );
    ok = observe(intro, hop.introspect, 200, "introspect") && check(intro, { "introspect active": (r) => r.json("active") === true }) && ok;
  }
  flowFailed.add(!ok, { flow: "token" });
}

export function resource(data) {
  tagStep(data);
  const at = data.tokens[Math.floor(Math.random() * data.tokens.length)];
  const bearer = { authorization: `Bearer ${at}` };
  const intro = http.post(
    `${GATEWAY}/connect/introspect`,
    { token: at },
    { headers: bearer, tags: { name: "POST connect/introspect (resource)" } },
  );
  let ok =
    observe(intro, hop.resourceIntrospect, 200, "introspect") && check(intro, { "introspect active": (r) => r.json("active") === true });
  const ui = http.get(`${GATEWAY}/connect/userinfo`, { headers: bearer, tags: { name: "GET connect/userinfo" } });
  ok = observe(ui, hop.userinfo, 200, "userinfo") && check(ui, { "userinfo sub": (r) => !!r.json("sub") }) && ok;
  flowFailed.add(!ok, { flow: "resource" });
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
const randomString = (n) => {
  let s = "";
  for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return s;
};
const sameHost = (url, base) => url.startsWith(base + "/") || url === base;

// /connect/authorize -> (302) login app /login?login_challenge=... -> (200 halaman login).
// Redirect diikuti manual agar setiap hop terukur sendiri dan tidak pernah lari ke Azure/IdP luar.
function startAuthorize(jar, tags) {
  const verifier = randomString(64);
  const challenge = sha256(verifier, "base64rawurl");
  const q = [
    ["response_type", "code"],
    ["client_id", SPA_CLIENT_ID],
    ["redirect_uri", SPA_REDIRECT_URI],
    ["scope", SPA_SCOPE],
    ["state", randomString(24)],
    ["nonce", randomString(24)],
    ["code_challenge", challenge],
    ["code_challenge_method", "S256"],
  ]
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");

  const a = http.get(`${GATEWAY}/connect/authorize?${q}`, { redirects: 0, jar, tags: { name: "GET connect/authorize", ...tags } });
  hop.authorize.add(a.timings.duration);
  if (a.status === 429) rateLimited.add(1, { endpoint: "authorize" });
  const loc = a.headers.Location ?? a.headers.location ?? "";
  if (!check(a, { "authorize redirect ke login": (r) => r.status === 302 || r.status === 303 }) || !loc.includes("login_challenge=")) {
    return { ok: false, reason: `authorize -> ${a.status} ${loc || String(a.body ?? "").slice(0, 200)}` };
  }
  const loginUrl = loc.startsWith("http") ? loc : `${GATEWAY}${loc}`;
  if (!sameHost(loginUrl, AUTH)) return { ok: false, reason: `redirect ke host tak terduga: ${loginUrl}` };

  const l = http.get(loginUrl, { redirects: 0, jar, tags: { name: "GET login page", ...tags } });
  hop.login.add(l.timings.duration);
  if (l.status === 429) rateLimited.add(1, { endpoint: "login" });
  // 200 = halaman login dirender; 303 ke /login/federate = app hanya punya 1 provider federasi (tetap sukses,
  // seluruh pekerjaan server sudah terjadi; redirect ke IdP luar sengaja tidak diikuti).
  const ok = check(l, { "login page 200/303": (r) => r.status === 200 || r.status === 303 });
  return ok ? { ok: true } : { ok: false, reason: `login page -> ${l.status} ${String(l.body ?? "").slice(0, 200)}` };
}

export function authorize(data) {
  tagStep(data);
  const r = startAuthorize(new http.CookieJar(), {});
  if (!r.ok && __ENV.DEBUG === "1") console.warn(r.reason);
  flowFailed.add(!r.ok, { flow: "authorize" });
}

// ───────────────────────────── ringkasan ─────────────────────────────

export function handleSummary(data) {
  const m = data.metrics;
  const pick = (key, stat) => (m[key] && m[key].values[stat] !== undefined ? m[key].values[stat] : null);
  const fmtMs = (v) => (v === null ? "-" : `${v.toFixed(0)}ms`.padStart(8));
  const fmtPct = (v) => (v === null ? "-" : `${(v * 100).toFixed(2)}%`.padStart(8));
  const lines = ["", "══════ Per step (cari step pertama di mana p95 melonjak / error naik / RPS aktual < target) ══════"];
  const durations = STEPS.map((s) => seconds(s.ramp) + seconds(s.hold));
  for (const name of ACTIVE) {
    lines.push("", `▶ ${name}`, "  step   target   aktual/s      p95     p99   error");
    const peak = PEAK[name] * SCALE;
    STEPS.forEach((s, i) => {
      const step = i + 1;
      const iters = pick(`iterations{scenario:${name},step:${step}}`, "count");
      const actual = iters === null ? "-" : (iters / durations[i]).toFixed(1);
      lines.push(
        `  ${String(step).padStart(4)} ${String(Math.round((peak * s.pct) / 100)).padStart(8)} ${String(actual).padStart(10)} ` +
          `${fmtMs(pick(`http_req_duration{scenario:${name},step:${step}}`, "p(95)"))}${fmtMs(pick(`http_req_duration{scenario:${name},step:${step}}`, "p(99)"))}` +
          `${fmtPct(pick(`http_req_failed{scenario:${name},step:${step}}`, "rate"))}`,
      );
    });
  }
  if (ACTIVE.includes("refresh")) {
    lines.push("", "▶ refresh murni (hanya POST refresh_token, tanpa login bootstrap)", "  step   jumlah/s      p95     p99");
    STEPS.forEach((s, i) => {
      const key = `hop_token_refresh{step:${i + 1}}`;
      const count = m[key] && m[key].values.count !== undefined ? m[key].values.count : null;
      lines.push(
        `  ${String(i + 1).padStart(4)} ${String(count === null ? "-" : (count / durations[i]).toFixed(1)).padStart(10)} ${fmtMs(pick(key, "p(95)"))}${fmtMs(pick(key, "p(99)"))}`,
      );
    });
  }
  lines.push("", "══════ Per hop (bandingkan untuk menemukan komponen terlambat) ══════");
  for (const t of Object.values(hop)) {
    const key = t.name;
    if (!m[key]) continue;
    lines.push(`  ${key.padEnd(32)} avg ${fmtMs(pick(key, "avg"))}  p95 ${fmtMs(pick(key, "p(95)"))}  max ${fmtMs(pick(key, "max"))}`);
  }
  lines.push(
    "",
    `  dropped_iterations: ${pick("dropped_iterations", "count") ?? 0} (>0 = k6 kehabisan VU: server sudah tidak sanggup / naikkan MAX_VUS)`,
    `  rate_limited_429  : ${pick("rate_limited_429", "count") ?? 0}`,
    ...(ACTIVE.includes("refresh")
      ? [
          `  refresh bootstrap : ${pick("refresh_bootstrap_logins", "count") ?? 0} login (1 per VU; request-nya ikut di tabel step refresh, lihat hop_token_refresh untuk refresh murni)`,
          `  refresh chain lost: ${pick("refresh_chain_lost", "count") ?? 0}`,
        ]
      : []),
    "",
  );
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = env("OUT_DIR", "scripts/loadtest/results");
  return {
    stdout: textSummary(data) + lines.join("\n"),
    [`${outDir}/summary-${PROFILE}-${stamp}.json`]: JSON.stringify(data, null, 2),
    [`${outDir}/summary-${PROFILE}-${stamp}.txt`]: lines.join("\n"),
  };
}

// Ringkasan bawaan k6 (dipanggil ulang karena handleSummary menggantikannya), tanpa sub-metrik step agar tidak bising.
function textSummary(data) {
  const out = ["", `checks: ${((data.metrics.checks?.values.rate ?? 0) * 100).toFixed(2)}% lolos`];
  for (const [key, metric] of Object.entries(data.metrics)) {
    if (key.includes("step:") || key.startsWith("hop_")) continue;
    const v = metric.values;
    if (metric.type === "trend")
      out.push(`  ${key.padEnd(48)} avg=${v.avg.toFixed(1)} p95=${v["p(95)"].toFixed(1)} max=${v.max.toFixed(1)}`);
    else if (metric.type === "rate") out.push(`  ${key.padEnd(48)} ${(v.rate * 100).toFixed(2)}%`);
    else if (metric.type === "counter") out.push(`  ${key.padEnd(48)} ${v.count} (${v.rate.toFixed(1)}/s)`);
  }
  return out.join("\n");
}
