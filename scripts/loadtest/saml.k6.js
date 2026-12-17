// k6: SAML sign-in through the real stack (mock SP -> gateway /saml -> bridge -> Hydra -> login app
// consent -> bridge -> mock SP). Start the stack first:
//   cd apps/backend-api && npx tsx --env-file=.env ../../scripts/e2e/saml-stack.mts --serve 300
// then:
//   k6 run -e RATES=5,10,20 -e STEP=30s scripts/loadtest/saml.k6.js
//
// The user's sign-in is accepted through the Hydra admin API (as in thermis.k6.js), because the login
// app limits /login/local per address; consent goes through the login app (skipped for SAML clients).
import http from "k6/http";
import exec from "k6/execution";
import { check } from "k6";
import { Trend, Rate } from "k6/metrics";

const env = (k, d) => (__ENV[k] !== undefined && __ENV[k] !== "" ? __ENV[k] : d);
const STACK = JSON.parse(open(env("STACK_FILE", "./results/saml-stack.json")));
const HYDRA_ADMIN = env("HYDRA_ADMIN", "http://127.0.0.1:4445");
const RATES = env("RATES", "5,10,20").split(",").map(Number);
const STEP = env("STEP", "30s");
const stepSeconds = Number(STEP.replace(/s$/, ""));

const stages = [];
for (const r of RATES) stages.push({ duration: "5s", target: r }, { duration: STEP, target: r });
stages.push({ duration: "5s", target: 0 });

export const options = {
  scenarios: {
    saml: {
      executor: "ramping-arrival-rate",
      startRate: 1,
      timeUnit: "1s",
      preAllocatedVUs: 20,
      maxVUs: Number(env("MAX_VUS", 100)),
      stages,
    },
  },
  thresholds: Object.fromEntries(
    RATES.flatMap((_, i) => [
      [`flow_duration{step:${i + 1}}`, ["p(95)>=0"]],
      [`saml_failed{step:${i + 1}}`, ["rate>=0"]],
    ]).concat([["saml_failed", ["rate<0.05"]]]),
  ),
  summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max", "count"],
};

const hop = {
  sso: new Trend("hop_bridge_sso", true),
  authorize: new Trend("hop_gateway_authorize", true),
  accept: new Trend("hop_hydra_admin_accept", true),
  consent: new Trend("hop_login_app_consent", true),
  callback: new Trend("hop_bridge_callback", true),
  acs: new Trend("hop_sp_acs", true),
};
const flow = new Trend("flow_duration", true);
const failed = new Rate("saml_failed");
const ends = RATES.map((_, i) => (i + 1) * (5 + stepSeconds));
const tagStep = () => {
  const t = exec.instance.currentTestRunDuration / 1000;
  const i = ends.findIndex((e) => t < e);
  exec.vu.metrics.tags.step = String(i === -1 ? RATES.length : i + 1);
};
const location = (res, base) => {
  const l = res.headers.Location ?? res.headers.location ?? "";
  return l.startsWith("http") ? l : new URL(l, base).href;
};
const param = (url, name) => (new RegExp(`[?&]${name}=([^&#]*)`).exec(url) ?? [])[1];

export default function () {
  tagStep();
  const jar = new http.CookieJar();
  const get = (url, trend) => {
    const r = http.get(url, { redirects: 0, jar });
    if (trend) trend.add(r.timings.duration);
    return r;
  };
  const t0 = Date.now();
  let ok = false;
  try {
    const sso = location(get(`${STACK.mockSp}/login`), STACK.mockSp);
    const toAuthorize = get(sso, hop.sso);
    if (toAuthorize.status !== 302) return;
    const authorize = get(location(toAuthorize, STACK.gateway), hop.authorize);
    const challenge = decodeURIComponent(param(location(authorize, STACK.gateway), "login_challenge") ?? "");
    if (!challenge) return;
    const accepted = http.put(
      `${HYDRA_ADMIN}/admin/oauth2/auth/requests/login/accept?login_challenge=${encodeURIComponent(challenge)}`,
      // The same login context the login app stores after a local sign-in: its consent step reads the
      // user's claims (email for the NameID) from it.
      JSON.stringify({
        subject: `k6-saml-${exec.vu.idInTest}`,
        remember: false,
        context: {
          providerId: STACK.localProviderId,
          providerType: "LOCAL",
          profile: { email: `k6-saml-${exec.vu.idInTest}@thermis.test`, name: "K6 SAML" },
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
    hop.accept.add(accepted.timings.duration);
    if (accepted.status !== 200) return;
    let next = get(accepted.json("redirect_to"));
    let base = STACK.gateway;
    for (let i = 0; i < 6 && next.status >= 300 && next.status < 400; i++) {
      const target = location(next, base);
      if (target.indexOf("/saml/oidc-callback") >= 0) break;
      base = target;
      next = get(target, target.indexOf("/consent") >= 0 ? hop.consent : null);
    }
    const page = get(location(next, base), hop.callback);
    const m = /name="SAMLResponse" value="([^"]+)"/.exec(page.body ?? "");
    if (page.status !== 200 || !m) return;
    const acs = http.post(`${STACK.mockSp}/acs`, {
      SAMLResponse: m[1]
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&"),
    });
    hop.acs.add(acs.timings.duration);
    ok = check(acs, { "SP accepted the SAML response": (r) => r.status === 200 && r.json("ok") === true });
  } finally {
    flow.add(Date.now() - t0);
    failed.add(!ok);
  }
}

export function handleSummary(data) {
  const m = data.metrics;
  const pick = (k, s) => (m[k] && m[k].values[s] !== undefined ? m[k].values[s] : null);
  const ms = (v) => (v === null ? "-" : `${Math.round(v)}ms`);
  const lines = ["", "step  target/s  done/s   p95 flow   p99 flow   failed"];
  RATES.forEach((r, i) => {
    const c = pick(`flow_duration{step:${i + 1}}`, "count");
    lines.push(
      `${String(i + 1).padStart(4)}  ${String(r).padStart(8)}  ${String(c === null ? "-" : (c / (5 + stepSeconds)).toFixed(1)).padStart(6)}  ${ms(pick(`flow_duration{step:${i + 1}}`, "p(95)")).padStart(9)}  ${ms(pick(`flow_duration{step:${i + 1}}`, "p(99)")).padStart(9)}  ${((pick(`saml_failed{step:${i + 1}}`, "rate") ?? 0) * 100).toFixed(2)}%`,
    );
  });
  lines.push("", "hop                        avg      p95      max");
  for (const t of Object.values(hop))
    lines.push(
      `${t.name.padEnd(24)} ${ms(pick(t.name, "avg")).padStart(7)} ${ms(pick(t.name, "p(95)")).padStart(8)} ${ms(pick(t.name, "max")).padStart(8)}`,
    );
  lines.push(`dropped_iterations: ${pick("dropped_iterations", "count") ?? 0}`, "");
  return { stdout: lines.join("\n") };
}
