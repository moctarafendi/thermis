// End to end against the running local stack, through the gateway (/saml/* -> bridge):
//   mock SP -> gateway /saml/sso -> bridge -> gateway /connect/authorize -> Hydra -> (login accepted
//   through the Hydra admin API, as the login app does) -> gateway /saml/oidc-callback -> bridge -> SP
//
// Needs: Hydra (admin on HYDRA_ADMIN), the gateway on GATEWAY started with
// SAML_BRIDGE_URL=http://127.0.0.1:4600. Creates a temporary OAuth client in Hydra exactly as the API
// does for a SAML application (private_key_jwt, jwks_uri = the bridge's /saml/jwks) and deletes it
// again. The internal API is replaced by a stub that lists the mock SP with that client.
//   node --test test/stack.e2e.mjs        (yarn workspace @thermis/saml-bridge test:stack)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createBridge } from "../src/bridge.mjs";
import { createSpRegistry, internalApiSource } from "../src/sp-registry.mjs";
import { startFakeInternalApi, spEntry } from "./helpers/fake-internal-api.mjs";
import { keyPair } from "./helpers/keys.mjs";
import { startMockSp } from "./helpers/mock-sp.mjs";

const GATEWAY = process.env.GATEWAY ?? "http://localhost:4444";
const HYDRA_ADMIN = process.env.HYDRA_ADMIN ?? "http://127.0.0.1:4445";
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT ?? 4600);
const clientId = `saml-bridge-e2e-${randomBytes(4).toString("hex")}`;
const serviceToken = randomBytes(32).toString("hex");
let bridge, sp, api;
const logs = []; // printed when the test fails

before(async () => {
  const probe = await fetch(`${GATEWAY}/saml/metadata`).catch(() => null);
  assert.ok(probe, `gateway ${GATEWAY} not reachable`);
  const created = await fetch(`${HYDRA_ADMIN}/admin/clients`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      client_name: "SAML bridge e2e (temporary)",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      scope: "openid email profile",
      redirect_uris: [`${GATEWAY}/saml/oidc-callback`],
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_signing_alg: "RS256",
      jwks_uri: `http://127.0.0.1:${BRIDGE_PORT}/saml/jwks`,
      skip_consent: true,
    }),
  });
  assert.equal(created.status, 201, "create the bridge's OIDC client in Hydra");
  sp = await startMockSp(keyPair("e2e-sp"));
  api = await startFakeInternalApi({ serviceToken });
  api.serviceProviders = [
    spEntry(sp, {
      name: "E2E SP",
      clientId,
      attributes: [
        { name: "email", claim: "email" },
        { name: "name", claim: "name" },
      ],
    }),
  ];
  bridge = createBridge(
    {
      publicUrl: GATEWAY,
      oidcIssuer: GATEWAY,
      oidcInternalUrl: GATEWAY,
      oidcTokenAudience: `${GATEWAY}/oauth2/token`,
      scopes: "openid email profile",
      ...keyPair("e2e-idp"),
      clientKey: keyPair("e2e-client").privateKey,
      transactionSecret: randomBytes(32).toString("hex"),
      wantAuthnRequestsSigned: true,
      assertionLifetimeMs: 300_000,
      transactionLifetimeMs: 600_000,
    },
    createSpRegistry({ fetchList: internalApiSource({ baseUrl: api.url, serviceToken }) }),
    { log: (e) => logs.push(e) },
  );
  await new Promise((r) => bridge.server.listen(BRIDGE_PORT, "127.0.0.1", r));
  const metadata = await fetch(`${GATEWAY}/saml/metadata`);
  assert.equal(metadata.status, 200, "gateway must forward /saml/* (SAML_BRIDGE_URL)");
  sp.trustIdp(await metadata.text());
});

after(async () => {
  bridge?.server.closeAllConnections?.();
  bridge?.server.close();
  sp?.close();
  api?.close();
  await fetch(`${HYDRA_ADMIN}/admin/clients/${clientId}`, { method: "DELETE" }).catch(() => {});
});

function browser() {
  const jar = new Map();
  return async (url, init = {}) => {
    const u = new URL(url);
    const headers = { ...(init.headers ?? {}) };
    const c = jar.get(u.host);
    if (c?.size) headers.cookie = [...c].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const sc of res.headers.getSetCookie()) {
      const [nv] = sc.split(";");
      const i = nv.indexOf("=");
      if (!jar.has(u.host)) jar.set(u.host, new Map());
      jar.get(u.host).set(nv.slice(0, i), nv.slice(i + 1));
    }
    return res;
  };
}
const loc = (res) => new URL(res.headers.get("location") ?? "", GATEWAY).href;
async function accept(kind, challenge, body) {
  const res = await fetch(`${HYDRA_ADMIN}/admin/oauth2/auth/requests/${kind}/accept?${kind}_challenge=${encodeURIComponent(challenge)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, `${kind} accept`);
  return (await res.json()).redirect_to;
}

test("SAML sign-in through the gateway and Hydra", async () => {
  const go = browser();
  const sso = loc(await go(`${sp.base}/login?relay=%2Fhome`));
  assert.ok(sso.startsWith(`${GATEWAY}/saml/sso?`), sso);
  const toAuthorize = await go(sso);
  assert.equal(toAuthorize.status, 302, await toAuthorize.clone().text());
  assert.ok(loc(toAuthorize).startsWith(`${GATEWAY}/connect/authorize?`));
  const authorize = await go(loc(toAuthorize));
  const loginChallenge = new URL(loc(authorize)).searchParams.get("login_challenge");
  assert.ok(loginChallenge, `login_challenge in ${loc(authorize)}`);
  let next = await go(await accept("login", loginChallenge, { subject: "saml-e2e-user", remember: false }));
  const consentChallenge = new URL(loc(next)).searchParams.get("consent_challenge");
  if (consentChallenge) {
    next = await go(
      await accept("consent", consentChallenge, {
        // only when consent is not skipped
        grant_scope: ["openid", "email", "profile"],
        remember: false,
        session: { id_token: { email: "saml-e2e@thermis.test", name: "SAML E2E" } },
      }),
    );
  }
  const callback = loc(next);
  assert.ok(callback.startsWith(`${GATEWAY}/saml/oidc-callback?`), callback);
  const page = await go(callback);
  const html = await page.text();
  assert.equal(page.status, 200, html.slice(0, 300));
  const value = (name) => /name="NAME" value="([^"]*)"/.source.replace("NAME", name);
  const unescape = (s) =>
    s
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  const form = new URLSearchParams({
    SAMLResponse: unescape(new RegExp(value("SAMLResponse")).exec(html)[1]),
    RelayState: unescape(new RegExp(value("RelayState")).exec(html)[1]),
  });
  const acs = await fetch(`${sp.base}/acs`, { method: "POST", body: form });
  const result = await acs.json();
  assert.equal(
    acs.status,
    200,
    `${JSON.stringify(result)}
bridge log: ${JSON.stringify(logs.filter((l) => l.level !== "info" || /error/.test(l.msg)))}`,
  );
  assert.equal(result.nameID, "saml-e2e@thermis.test");
  assert.equal(result.attributes.name, "SAML E2E");
  assert.equal(result.relayState, "/home");
});

test("sign-in cancelled at the login app: B2C-style error Response through the gateway", async () => {
  const go = browser();
  const toAuthorize = await go(loc(await go(`${sp.base}/login?relay=%2Fhome`)));
  const authorize = await go(loc(toAuthorize));
  const loginChallenge = new URL(loc(authorize)).searchParams.get("login_challenge");
  // What the login app does when the user presses Cancel.
  const rejected = await fetch(
    `${HYDRA_ADMIN}/admin/oauth2/auth/requests/login/reject?login_challenge=${encodeURIComponent(loginChallenge)}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: "access_denied", error_description: "The user cancelled the sign-in" }),
    },
  );
  assert.equal(rejected.status, 200);
  let next = await go((await rejected.json()).redirect_to);
  // Hydra -> client redirect_uri (the bridge callback) with error=access_denied
  while (next.status === 302 && !loc(next).startsWith(`${GATEWAY}/saml/oidc-callback`)) next = await go(loc(next));
  const page = await go(loc(next));
  const html = await page.text();
  assert.equal(page.status, 200, html.slice(0, 300));
  const xml = Buffer.from(/name="SAMLResponse" value="([^"]+)"/.exec(html)[1], "base64").toString("utf8");
  assert.match(xml, /status:Responder/);
  assert.match(xml, /<samlp:StatusMessage>Id:[0-9a-f-]{36} ; Message: THERMIS-SAML-001: /);
  assert.match(xml, /<IsPolicySpecificError>true<\/IsPolicySpecificError>/);
  assert.doesNotMatch(xml, /Assertion/);
  assert.match(html, /name="RelayState" value="\/home"/);
});
