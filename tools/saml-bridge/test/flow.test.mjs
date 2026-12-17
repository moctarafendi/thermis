// Whole sign-in flows: mock SP -> bridge -> fake OpenID Provider -> bridge -> mock SP. No stack needed.
// Service providers come from a fake internal API; the bridge authenticates per application with
// private_key_jwt (the fake OP verifies it against the bridge's /saml/jwks).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import samlify from "samlify";
import { createBridge, SAML_ERRORS } from "../src/bridge.mjs";
import { createSpRegistry, internalApiSource } from "../src/sp-registry.mjs";
import { createMetrics } from "../src/metrics.mjs";
import { keyPair } from "./helpers/keys.mjs";
import { startFakeOp } from "./helpers/fake-op.mjs";
import { startFakeInternalApi, spEntry } from "./helpers/fake-internal-api.mjs";
import { startMockSp } from "./helpers/mock-sp.mjs";

const serviceToken = "s".repeat(40);
let op, api, bridge, bridgeUrl, sp, spUnsignedReq, spPersistent, spLate;
const metrics = createMetrics({ service: "saml-bridge" });
const logs = [];

before(async () => {
  op = await startFakeOp();
  api = await startFakeInternalApi({ serviceToken });
  sp = await startMockSp(keyPair("sp"));
  spUnsignedReq = await startMockSp({ ...keyPair("sp-unsigned"), signRequests: false });
  spPersistent = await startMockSp(keyPair("sp-persistent"));
  spLate = await startMockSp(keyPair("sp-late"));
  api.serviceProviders = [
    spEntry(sp, {
      name: "Mock SP",
      clientId: "client-sp",
      attributes: [
        { name: "email", claim: "email" },
        { name: "displayName", claim: "name" },
        { name: "firstName", claim: "given_name" },
        { name: "groups", claim: "groups" },
        { name: "missing", claim: "preferred_username" },
      ],
    }),
    spEntry(spUnsignedReq, { name: "Unsigned requests", clientId: "client-unsigned", requireSignedAuthnRequests: false }),
    spEntry(spPersistent, { name: "Persistent", clientId: "client-persistent", nameIdFormat: "persistent" }),
  ];
  for (const c of ["client-sp", "client-unsigned", "client-persistent", "client-late"]) op.clients.add(c);

  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  bridgeUrl = `http://127.0.0.1:${probe.address().port}`;
  probe.close();
  const config = {
    publicUrl: bridgeUrl,
    oidcIssuer: op.issuer,
    oidcInternalUrl: op.internalUrl,
    oidcTokenAudience: `${op.issuer}/oauth2/token`,
    scopes: "openid email profile",
    ...keyPair("idp"),
    clientKey: keyPair("client").privateKey,
    transactionSecret: "x".repeat(40),
    wantAuthnRequestsSigned: true,
    assertionLifetimeMs: 300_000,
    transactionLifetimeMs: 600_000,
  };
  const registry = createSpRegistry({
    fetchList: internalApiSource({ baseUrl: api.url, serviceToken }),
    refreshMs: 60_000,
    missRefreshMs: 0,
    log: (e) => logs.push(e),
  });
  bridge = createBridge(config, registry, { log: (e) => logs.push(e), metrics });
  await new Promise((r) => bridge.server.listen(Number(new URL(bridgeUrl).port), "127.0.0.1", r));
  op.clientJwksUri = `${bridgeUrl}/saml/jwks`;
  for (const s of [sp, spPersistent, spLate]) s.trustIdp(bridge.metadataXml);
  // An SP that does not sign its requests (allowed for this SP only) refuses metadata that asks for
  // signed requests, as a real one could; it is given the unsigned variant.
  spUnsignedReq.trustIdp(bridge.metadataXml.replace('WantAuthnRequestsSigned="true"', 'WantAuthnRequestsSigned="false"'));
});

after(() => {
  for (const s of [sp, spUnsignedReq, spPersistent, spLate]) s?.close();
  bridge?.server.closeAllConnections?.();
  bridge?.server.close();
  op?.close();
  api?.close();
});

// ── browser ──
function browser() {
  const jar = new Map();
  return async (url, init = {}) => {
    const u = new URL(url);
    const headers = { ...(init.headers ?? {}) };
    const cookies = jar.get(u.host);
    if (cookies?.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [nv] = c.split(";");
      const i = nv.indexOf("=");
      if (!jar.has(u.host)) jar.set(u.host, new Map());
      if (/Max-Age=0/i.test(c)) jar.get(u.host).delete(nv.slice(0, i));
      else jar.get(u.host).set(nv.slice(0, i), nv.slice(i + 1));
    }
    return res;
  };
}
const loc = (res) => res.headers.get("location") ?? "";
const unescape = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/** SP /login -> bridge -> OP -> bridge callback. Returns the step responses and the auto-POST form. */
async function signIn(mockSp = sp, query = "", go = browser()) {
  const sso = loc(await go(`${mockSp.base}/login${query}`));
  const toOp = await go(sso);
  if (toOp.status !== 302) return { stoppedAt: "sso", res: toOp, go };
  const callback = loc(await go(loc(toOp)));
  const page = await go(callback);
  if (page.status !== 200) return { stoppedAt: "callback", res: page, callback, go };
  const html = await page.text();
  return {
    callback,
    go,
    page,
    form: {
      action: unescape(/action="([^"]+)"/.exec(html)[1]),
      SAMLResponse: unescape(/name="SAMLResponse" value="([^"]+)"/.exec(html)[1]),
      RelayState: /name="RelayState" value="([^"]*)"/.exec(html) ? unescape(/name="RelayState" value="([^"]*)"/.exec(html)[1]) : undefined,
    },
  };
}
const postAcs = async (action, fields) => {
  const res = await fetch(action, { method: "POST", body: new URLSearchParams(Object.entries(fields).filter(([, v]) => v !== undefined)) });
  return { status: res.status, json: await res.json() };
};
const xmlOf = (b64) => Buffer.from(b64, "base64").toString("utf8");
const b64Of = (xml) => Buffer.from(xml, "utf8").toString("base64");

/** Checks a B2C-style error Response and returns its StatusMessage. */
function assertErrorResponse(form, { inResponseTo }) {
  const xml = xmlOf(form.SAMLResponse);
  assert.match(xml, /<samlp:StatusCode Value="urn:oasis:names:tc:SAML:2\.0:status:Responder"\/>/);
  assert.match(xml, /<samlp:StatusDetail><IsPolicySpecificError>true<\/IsPolicySpecificError><\/samlp:StatusDetail>/);
  assert.doesNotMatch(xml, /Assertion/);
  if (inResponseTo) assert.match(xml, new RegExp(`InResponseTo="${inResponseTo}"`));
  // Signed by the IdP key from the metadata.
  const idp = samlify.IdentityProvider({ metadata: bridge.metadataXml });
  const [verified] = samlify.SamlLib.verifySignature(xml, {
    metadata: idp.entityMeta,
    signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
  });
  assert.ok(verified, "error response signature");
  return /<samlp:StatusMessage>([^<]*)<\/samlp:StatusMessage>/.exec(xml)[1];
}

// ── tests ──

test("metadata and JWKS: entityID under /saml, signing certificate, client-authentication key", async () => {
  const xml = await (await fetch(`${bridgeUrl}/saml/metadata`)).text();
  assert.match(xml, new RegExp(`entityID="${bridgeUrl}/saml/metadata"`));
  assert.match(xml, /WantAuthnRequestsSigned="true"/);
  assert.match(xml, /X509Certificate/);
  const jwks = await (await fetch(`${bridgeUrl}/saml/jwks`)).json();
  assert.equal(jwks.keys.length, 1);
  assert.equal(jwks.keys[0].kty, "RSA");
  assert.ok(jwks.keys[0].kid);
  assert.equal(jwks.keys[0].d, undefined, "public key only");
});

test("health: ready once the OIDC provider and the internal API answered", async () => {
  assert.equal((await fetch(`${bridgeUrl}/health/live`)).status, 200);
  assert.equal((await fetch(`${bridgeUrl}/health/ready`)).status, 200);
});

test("sign-in: signed Response with NameID, mapped attributes, RelayState and AuthnStatement", async () => {
  op.tokenClients.length = 0;
  const r = await signIn(sp, "?relay=%2Fdashboard%3Ftab%3D1");
  assert.ok(r.form, `stopped at ${r.stoppedAt}`);
  assert.equal(r.form.action, `${sp.base}/acs`);
  const xml = xmlOf(r.form.SAMLResponse);
  assert.match(xml, /<ds:Signature/);
  assert.match(xml, /AuthnStatement AuthnInstant=/);
  assert.match(r.page.headers.get("content-security-policy"), new RegExp(`form-action ${sp.base}`));
  const { status, json } = await postAcs(r.form.action, r.form);
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.nameID, "alice@thermis.test");
  assert.equal(json.attributes.email, "alice@thermis.test");
  assert.equal(json.attributes.displayName, "Alice Test");
  assert.equal(json.attributes.firstName, "Alice");
  assert.deepEqual(json.attributes.groups, ["a", "b"]);
  assert.equal(json.attributes.missing, undefined);
  assert.equal(json.relayState, "/dashboard?tab=1");
  assert.ok(json.sessionIndex);
  assert.deepEqual(op.tokenClients, ["client-sp"], "the application's own client, authenticated with private_key_jwt");
});

test("each SAML application signs in with its own OAuth client", async () => {
  op.authorizeRequests.length = 0;
  await signIn(sp);
  await signIn(spPersistent);
  assert.deepEqual(
    op.authorizeRequests.map((q) => q.client_id),
    ["client-sp", "client-persistent"],
  );
});

test("server-to-server calls use OIDC_INTERNAL_URL, the browser the public authorization endpoint", async () => {
  op.tokenHosts.length = 0;
  const go = browser();
  const toOp = await go(loc(await go(`${sp.base}/login`)));
  assert.ok(loc(toOp).startsWith(`${op.issuer}/connect/authorize?`));
  assert.ok((await signIn()).form);
  assert.deepEqual([...new Set(op.tokenHosts)], [new URL(op.internalUrl).host]);
});

test("persistent NameID = subject, default attributes", async () => {
  const r = await signIn(spPersistent);
  const { status, json } = await postAcs(r.form.action, r.form);
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.nameID, "user-1");
  assert.match(xmlOf(r.form.SAMLResponse), /nameid-format:persistent/);
  assert.equal(json.attributes.given_name, "Alice");
});

test("an attribute value that looks like a template placeholder or XML stays literal", async () => {
  const saved = op.user.name;
  op.user.name = '{ID} <x>&"';
  try {
    const r = await signIn();
    const { status, json } = await postAcs(r.form.action, r.form);
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.attributes.displayName, '{ID} <x>&"');
  } finally {
    op.user.name = saved;
  }
});

test("SP rejects a replayed, tampered or wrapped Response", async () => {
  const r = await signIn();
  assert.equal((await postAcs(r.form.action, r.form)).status, 200);
  assert.equal((await postAcs(r.form.action, r.form)).status, 400, "replay");

  const r2 = await signIn();
  const xml = xmlOf(r2.form.SAMLResponse);
  assert.equal(
    (await postAcs(r2.form.action, { SAMLResponse: b64Of(xml.replace(/alice@thermis\.test/g, "admin@thermis.test")) })).status,
    400,
    "tampered",
  );
  const assertion = /<saml:Assertion[\s\S]*<\/saml:Assertion>/.exec(xml)[0];
  const evil = assertion
    .replace(/<ds:Signature[\s\S]*<\/ds:Signature>/, "")
    .replace(/alice@thermis\.test/g, "admin@thermis.test")
    .replace(/ID="_[0-9a-f]+"/, 'ID="_evil"');
  for (const doc of [xml.replace(assertion, evil + assertion), xml.replace(assertion, assertion + evil)]) {
    const res = await postAcs(r2.form.action, { SAMLResponse: b64Of(doc) });
    assert.equal(res.status, 400, "wrapped");
    assert.notEqual(res.json.nameID, "admin@thermis.test");
  }
});

test("AuthnRequest: unsigned or re-signed message is rejected when signatures are required", async () => {
  const go = browser();
  const sso = loc(await go(`${sp.base}/login`));
  assert.equal((await fetch(sso.replace(/&Signature=[^&]*/, ""), { redirect: "manual" })).status, 400);
  const u = new URL(sso);
  const xml = zlib
    .inflateRawSync(Buffer.from(u.searchParams.get("SAMLRequest"), "base64"))
    .toString()
    .replace("<samlp:AuthnRequest ", '<samlp:AuthnRequest Consent="x" ');
  u.searchParams.set("SAMLRequest", zlib.deflateRawSync(xml).toString("base64"));
  assert.equal((await fetch(u, { redirect: "manual" })).status, 400);
});

test("AuthnRequest: an SP configured without signature requirement can sign in unsigned", async () => {
  const r = await signIn(spUnsignedReq);
  assert.ok(r.form, `stopped at ${r.stoppedAt}`);
  assert.equal((await postAcs(r.form.action, r.form)).status, 200);
});

test("AuthnRequest: unknown SP, foreign ACS URL, oversized RelayState are rejected with an error page", async () => {
  const unknown = await signIn(spLate);
  assert.equal(unknown.stoppedAt, "sso");
  assert.equal(unknown.res.status, 400);
  const unknownPage = await unknown.res.text();
  assert.match(unknownPage, /not registered/);
  // The page shows a reference; the log line with the same id says why.
  const ref = unknownPage.match(/Reference: <code>([0-9a-f-]{36})<\/code>/)[1];
  assert.equal(unknown.res.headers.get("x-correlation-id"), ref);
  assert.ok(
    logs.some((l) => l.correlationId === ref && l.msg === "AuthnRequest from unknown service provider" && l.issuer === spLate.entityID),
  );

  const acs = await signIn(sp, `?acs=${encodeURIComponent("https://evil.example/acs")}`);
  assert.equal(acs.stoppedAt, "sso");
  assert.match(await acs.res.text(), /response address is not registered/);

  const relay = await signIn(sp, `?relay=${"r".repeat(600)}`);
  assert.equal(relay.stoppedAt, "sso");
  assert.match(await relay.res.text(), /RelayState is too long/);
});

test("an application registered in the portal works without restarting the bridge", async () => {
  api.serviceProviders.push(spEntry(spLate, { name: "Late", clientId: "client-late" }));
  const r = await signIn(spLate); // unknown entityID -> the bridge reloads the list at once
  assert.ok(r.form, `stopped at ${r.stoppedAt}`);
  assert.equal((await postAcs(r.form.action, r.form)).status, 200);
});

test("internal API down: the last list keeps working", async () => {
  api.down = true;
  try {
    const r = await signIn(sp);
    assert.ok(r.form, `stopped at ${r.stoppedAt}`);
  } finally {
    api.down = false;
  }
});

test("ForceAuthn -> prompt=login, IsPassive -> prompt=none", async () => {
  op.authorizeRequests.length = 0;
  await signIn(sp, "?force=1");
  await signIn(sp, "?passive=1");
  await signIn(sp);
  assert.deepEqual(
    op.authorizeRequests.map((q) => q.prompt ?? null),
    ["login", "none", null],
  );
});

test("callback: needs the browser that started the sign-in, works once, rejects a forged cookie", async () => {
  const go = browser();
  const callback = loc(await go(loc(await go(loc(await go(`${sp.base}/login`))))));
  const stranger = await browser()(callback);
  assert.equal(stranger.status, 400);
  assert.match(await stranger.text(), /expired/);
  const strangerRef = stranger.headers.get("x-correlation-id");
  assert.ok(
    logs.some((l) => l.correlationId === strangerRef && l.reason === "no_cookie"),
    "callback without the cookie is logged",
  );
  assert.equal((await go(callback)).status, 200);
  assert.equal((await go(callback)).status, 400, "second use");

  const go2 = browser();
  const cb2 = loc(await go2(loc(await go2(loc(await go2(`${sp.base}/login`))))));
  const state = new URL(cb2).searchParams.get("state");
  const forged = await fetch(cb2, {
    headers: { cookie: `thermis_saml_tx_${state.slice(0, 16)}=${Buffer.from("x".repeat(64)).toString("base64url")}` },
    redirect: "manual",
  });
  assert.equal(forged.status, 400);
  assert.ok(logs.some((l) => l.correlationId === forged.headers.get("x-correlation-id") && l.reason === "invalid"));
});

test("sign-in cancelled or denied: B2C-style signed error Response to the SP's ACS, RelayState kept", async () => {
  const go = browser();
  const sso = loc(await go(`${sp.base}/login?relay=%2Fhome`));
  const requestId = zlib
    .inflateRawSync(Buffer.from(new URL(sso).searchParams.get("SAMLRequest"), "base64"))
    .toString()
    .match(/ID="([^"]+)"/)[1];
  op.nextError = "access_denied";
  const r = await signIn(sp, "?relay=%2Fhome", go);
  assert.ok(r.form, `stopped at ${r.stoppedAt}`);
  assert.equal(r.form.action, `${sp.base}/acs`);
  assert.equal(r.form.RelayState, "/home");
  const message = assertErrorResponse(r.form, {});
  assert.match(message, new RegExp(`^Id:[0-9a-f-]{36} ; Message: ${SAML_ERRORS.accessDenied.code}: `));
  assert.notEqual(requestId, undefined);
  // A samlify SP sees the failed status.
  const acs = await postAcs(r.form.action, r.form);
  assert.equal(acs.status, 400);
  assert.match(acs.json.error, /ERR_FAILED_STATUS.*Responder/);
  // The log has the same correlation id, so support can find the cause.
  const id = message.match(/^Id:([^ ]+)/)[1];
  assert.ok(logs.some((l) => l.correlationId === id && l.oidcError === "access_denied"));
});

test("passive sign-in without a session, and a user without the NameID value, get error Responses too", async () => {
  op.nextError = "login_required";
  const passive = await signIn(sp, "?passive=1");
  assert.match(assertErrorResponse(passive.form, {}), new RegExp(SAML_ERRORS.loginRequired.code));

  const savedEmail = op.user.email;
  op.user.email = "";
  try {
    const r = await signIn();
    assert.match(assertErrorResponse(r.form, {}), new RegExp(SAML_ERRORS.missingNameId.code));
  } finally {
    op.user.email = savedEmail;
  }
});

test("token request refused (client key not accepted): error Response with InResponseTo", async () => {
  const saved = op.clientJwksUri;
  op.clientJwksUri = `${bridgeUrl}/saml/jwks-wrong`;
  try {
    const r = await signIn();
    const inResponseTo = xmlOf(r.form.SAMLResponse).match(/InResponseTo="([^"]+)"/)[1];
    assert.match(inResponseTo, /^_/);
    assert.match(assertErrorResponse(r.form, { inResponseTo }), new RegExp(SAML_ERRORS.tokenFailed.code));
  } finally {
    op.clientJwksUri = saved;
  }
});

test("X-Request-Id from the gateway: returned, in the log lines, sent on to the token endpoint", async () => {
  const go = browser();
  const sso = loc(await go(`${sp.base}/login`));
  const toOp = await go(sso, { headers: { "x-request-id": "gw-sso-123456" } });
  assert.equal(toOp.headers.get("x-request-id"), "gw-sso-123456");
  assert.ok(logs.some((l) => l.requestId === "gw-sso-123456" && l.msg === "AuthnRequest accepted"));
  const callback = loc(await go(loc(toOp)));
  op.tokenRequestIds.length = 0;
  const page = await go(callback, { headers: { "x-request-id": "gw-callback-123" } });
  assert.equal(page.status, 200);
  assert.deepEqual(op.tokenRequestIds, ["gw-callback-123"]);
  assert.ok(logs.some((l) => l.requestId === "gw-callback-123" && l.msg === "SAML response issued" && l.samlRequestId));
  const own = await fetch(`${bridgeUrl}/saml/metadata`);
  assert.match(own.headers.get("x-request-id"), /^[0-9a-f-]{36}$/);
});

test("metrics: SAML results by code, rejections by kind, loaded SPs, requests per route", () => {
  const text = metrics.render();
  assert.match(text, /saml_responses_total\{service="saml-bridge",result="success"\} [1-9]/);
  assert.match(text, /saml_responses_total\{service="saml-bridge",result="THERMIS-SAML-001"\} [1-9]/);
  assert.match(text, /saml_requests_rejected_total\{service="saml-bridge",kind="AuthnRequest from unknown service provider"\} [1-9]/);
  assert.match(text, /saml_service_providers\{service="saml-bridge"\} [1-9]/);
  assert.match(text, /http_requests_total\{service="saml-bridge",method="GET",route="\/saml\/sso",status="3xx"\} [1-9]/);
  assert.doesNotMatch(text, /SAMLRequest|login_challenge/);
});

test("logs carry no tokens, codes or SAML messages", () => {
  const text = JSON.stringify(logs);
  assert.doesNotMatch(text, /at-[0-9a-f]{32}|SAMLResponse|eyJ/);
  assert.ok(logs.some((l) => l.msg === "SAML response issued"));
});
