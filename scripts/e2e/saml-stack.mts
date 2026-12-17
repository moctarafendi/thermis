// End-to-end check of SAML sign-in through the REAL stack (local/staging DB only):
//   mock SP -> gateway /saml/sso -> SAML bridge -> gateway /connect/authorize -> Hydra
//   -> login app (/login form, local account) -> Hydra -> login app /consent (auto, first party)
//   -> gateway /saml/oidc-callback -> bridge -> signed SAML Response -> mock SP
//
// What it sets up and removes again: a local account, an admin session, a SAML application registered
// through the management API (so Hydra gets the private_key_jwt client the API builds), a mock SP and
// a bridge reading the real internal API.
//
// Needs, running: Hydra, the login app, the API with SAML_BRIDGE_PUBLIC_URL=<gateway> and
// SAML_BRIDGE_JWKS_URI=http://127.0.0.1:<BRIDGE_PORT>/saml/jwks, the gateway with
// SAML_BRIDGE_URL=http://127.0.0.1:<BRIDGE_PORT>.
//
//   cd apps/backend-api
//   npx tsx --env-file=.env ../../scripts/e2e/saml-stack.mts            # one sign-in, then clean up
//   npx tsx --env-file=.env ../../scripts/e2e/saml-stack.mts --serve 300  # + keep serving for k6 (seconds)
//
// --serve writes scripts/loadtest/results/saml-stack.json (mock SP URL) for scripts/loadtest/saml.k6.js.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { loadEnv } from "../../apps/backend-api/src/config/env.js";
import { csrfTokenFor, newSessionToken, sha256 } from "../../apps/backend-api/src/http/middleware.js";
import { createPrisma } from "../../apps/backend-api/src/lib/prisma.js";
import { hashPassword } from "../../apps/backend-api/src/security/password.js";
import { createBridge } from "../../tools/saml-bridge/src/bridge.mjs";
import { createSpRegistry, internalApiSource } from "../../tools/saml-bridge/src/sp-registry.mjs";
import { keyPair } from "../../tools/saml-bridge/test/helpers/keys.mjs";
import { startMockSp } from "../../tools/saml-bridge/test/helpers/mock-sp.mjs";

const GATEWAY = process.env.GATEWAY ?? "http://localhost:4444";
const API = process.env.API ?? "http://localhost:4000";
const INTERNAL_API = process.env.INTERNAL_API ?? "http://127.0.0.1:4001";
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT ?? 4600);
const serveIdx = process.argv.indexOf("--serve");
const SERVE_SECONDS = serveIdx > 0 ? Number(process.argv[serveIdx + 1] ?? 300) : 0;

const env = loadEnv();
const db = createPrisma(env.DATABASE_URL);
const suffix = randomBytes(4).toString("hex");
const email = `e2e-saml-${suffix}@thermis.test`;
const password = randomBytes(18).toString("base64url");
const cleanup: (() => Promise<unknown>)[] = [];
let failed = false;

function step(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed = true;
  return ok;
}

/** A cookie jar per host:port, following nothing automatically. */
function browser() {
  const jar = new Map<string, Map<string, string>>();
  return async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
    const cookies = jar.get(u.host);
    if (cookies?.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [nv] = c.split(";");
      const i = nv!.indexOf("=");
      if (!jar.has(u.host)) jar.set(u.host, new Map());
      if (/Max-Age=0/i.test(c)) jar.get(u.host)!.delete(nv!.slice(0, i));
      else jar.get(u.host)!.set(nv!.slice(0, i), nv!.slice(i + 1));
    }
    return res;
  };
}
const loc = (res: Response, base: string) => new URL(res.headers.get("location") ?? "", base).href;
const unescape = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const hidden = (html: string, name: string) => {
  const m = new RegExp(`name="${name}" value="([^"]*)"`).exec(html);
  return m ? unescape(m[1]!) : undefined;
};

try {
  // ── setup ──
  await db.localAccount.create({ data: { email, displayName: "E2E SAML User", passwordHash: await hashPassword(password) } });
  cleanup.push(() => db.localAccount.deleteMany({ where: { email } }));
  const role = await db.role.findUniqueOrThrow({ where: { key: "SUPER_ADMIN" } });
  const admin = await db.administrator.upsert({
    where: { email: "e2e-saml-admin@thermis.test" },
    create: {
      email: "e2e-saml-admin@thermis.test",
      displayName: "E2E SAML",
      status: "ACTIVE",
      subject: "e2e-saml-admin",
      roles: { create: { roleId: role.id } },
    },
    update: { status: "ACTIVE" },
  });
  const token = newSessionToken();
  await db.adminSession.create({
    data: { tokenHash: sha256(token), administratorId: admin.id, expiresAt: new Date(Date.now() + 3600_000) },
  });
  cleanup.push(() => db.adminSession.deleteMany({ where: { tokenHash: sha256(token) } }));
  const adminHeaders = {
    cookie: `${env.SESSION_COOKIE_NAME}=${token}`,
    "x-csrf-token": csrfTokenFor(token),
    origin: env.PORTAL_ORIGIN,
    "content-type": "application/json",
  };

  const sp = await startMockSp(keyPair("e2e-stack-sp"));
  cleanup.push(async () => sp.close());
  const local = await db.identityProvider.findUniqueOrThrow({ where: { slug: "local" } });
  const created = await fetch(`${API}/api/applications`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({
      general: { name: `E2E SAML ${suffix}`, type: "SAML", owner: "E2E", businessDomain: "E2E", environment: "DEVELOPMENT" },
      oauth: { tokenEndpointAuthMethod: "private_key_jwt", grantTypes: ["authorization_code"], scopes: ["openid"] },
      identityProviders: { providerIds: [local.id], defaultProviderId: local.id },
      saml: {
        metadataXml: sp.metadata(),
        nameIdFormat: "emailAddress",
        attributes: [
          { name: "email", claim: "email" },
          { name: "displayName", claim: "name" },
        ],
      },
    }),
  });
  const createdBody = (await created.json()) as { application?: { id: string; saml?: { idp: unknown } }; error?: unknown };
  if (
    !step(
      "register SAML application through the API",
      created.status === 201,
      created.status === 201 ? "" : JSON.stringify(createdBody).slice(0, 300),
    )
  )
    throw new Error("setup failed");
  const appId = createdBody.application!.id;
  cleanup.push(() => fetch(`${API}/api/applications/${appId}`, { method: "DELETE", headers: adminHeaders }));

  let jwksHits = 0;
  const bridge = createBridge(
    {
      publicUrl: GATEWAY,
      oidcIssuer: GATEWAY,
      oidcInternalUrl: GATEWAY,
      oidcTokenAudience: `${GATEWAY}/oauth2/token`,
      scopes: "openid email profile",
      ...keyPair("e2e-stack-idp"),
      clientKey: keyPair("e2e-stack-client").privateKey,
      transactionSecret: randomBytes(32).toString("hex"),
      wantAuthnRequestsSigned: true,
      assertionLifetimeMs: 300_000,
      transactionLifetimeMs: 600_000,
    },
    createSpRegistry({
      fetchList: internalApiSource({ baseUrl: INTERNAL_API, serviceToken: env.INTERNAL_SERVICE_TOKEN }),
      missRefreshMs: 0,
    }),
    {
      log: (e: Record<string, unknown>) =>
        (e.level !== "info" || /error/.test(String(e.msg))) && console.log("  bridge:", JSON.stringify(e)),
    },
  );
  bridge.server.prependListener("request", (req) => void (req.url?.startsWith("/saml/jwks") && jwksHits++));
  await new Promise<void>((r) => bridge.server.listen(BRIDGE_PORT, "127.0.0.1", () => r()));
  cleanup.push(async () => (bridge.server.closeAllConnections(), bridge.server.close()));
  const md = await fetch(`${GATEWAY}/saml/metadata`);
  if (!step("gateway forwards /saml/metadata to the bridge", md.status === 200, `status ${md.status}`)) throw new Error("gateway");
  sp.trustIdp(await md.text());

  // ── one sign-in through the login app ──
  const go = browser();
  const sso = loc(await go(`${sp.base}/login?relay=%2Fhome`), sp.base);
  const toAuthorize = await go(sso);
  step("bridge accepts the signed AuthnRequest", toAuthorize.status === 302, `status ${toAuthorize.status}`);
  const authorize = await go(loc(toAuthorize, GATEWAY));
  let at = loc(authorize, GATEWAY);
  step("Hydra hands the sign-in to the login app", /\/login\?login_challenge=/.test(at), at.slice(0, 80));
  let res = await go(at);
  let html = await res.text();
  // Identify step (home-realm discovery) when the deployment uses it, then the password form.
  for (let i = 0; i < 3 && !/name="password"/.test(html); i++) {
    const action = new URL(unescape(/<form method="post" action="([^"]+)"/.exec(html)?.[1] ?? ""), at).href;
    res = await go(action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        _csrf: hidden(html, "_csrf") ?? "",
        login_challenge: hidden(html, "login_challenge") ?? "",
        email,
        action: "login",
      }),
    });
    if (res.status >= 300 && res.status < 400) {
      at = loc(res, at);
      res = await go(at);
    }
    html = await res.text();
  }
  const formAction = new URL(unescape(/<form method="post" action="([^"]+\/login\/local)"/.exec(html)?.[1] ?? "/login/local"), at).href;
  res = await go(formAction, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      _csrf: hidden(html, "_csrf") ?? "",
      login_challenge: hidden(html, "login_challenge") ?? "",
      email,
      password,
    }),
  });
  step("login app accepts the local account", res.status === 302 || res.status === 303, `status ${res.status}`);
  // Follow Hydra -> login app consent (auto for first-party clients) -> Hydra -> bridge callback.
  let next = res;
  let base = formAction;
  for (let i = 0; i < 8 && next.status >= 300 && next.status < 400; i++) {
    const target = loc(next, base);
    if (target.startsWith(`${GATEWAY}/saml/oidc-callback`)) break;
    base = target;
    next = await go(target);
  }
  const callback = loc(next, base);
  step(
    "Hydra returns to the bridge callback (consent skipped by the login app)",
    callback.startsWith(`${GATEWAY}/saml/oidc-callback?code=`),
    callback.slice(0, 90),
  );
  const page = await go(callback);
  html = await page.text();
  const samlResponse = hidden(html, "SAMLResponse");
  step("bridge issues a SAML response", page.status === 200 && !!samlResponse, `status ${page.status}`);
  const acs = await fetch(`${sp.base}/acs`, {
    method: "POST",
    body: new URLSearchParams({ SAMLResponse: samlResponse ?? "", RelayState: hidden(html, "RelayState") ?? "" }),
  });
  const result = (await acs.json()) as { nameID?: string; attributes?: Record<string, string>; relayState?: string; error?: string };
  step(
    "SP accepts it: NameID = the local account's email",
    acs.status === 200 && result.nameID === email,
    JSON.stringify(result).slice(0, 200),
  );
  step("attributes and RelayState", result.attributes?.displayName === "E2E SAML User" && result.relayState === "/home");
  console.log(`  Hydra fetched /saml/jwks ${jwksHits} time(s) for 1 token request`);

  if (SERVE_SECONDS > 0 && !failed) {
    mkdirSync("../../scripts/loadtest/results", { recursive: true });
    writeFileSync(
      "../../scripts/loadtest/results/saml-stack.json",
      JSON.stringify({ mockSp: sp.base, gateway: GATEWAY, localProviderId: local.id }),
    );
    console.log(`serving for ${SERVE_SECONDS}s (k6: scripts/loadtest/saml.k6.js) …`);
    const start = jwksHits;
    await new Promise((r) => setTimeout(r, SERVE_SECONDS * 1000));
    console.log(`  Hydra fetched /saml/jwks ${jwksHits - start} more time(s) while serving`);
  }
} catch (err) {
  failed = true;
  console.error("error:", err instanceof Error ? err.message : err);
} finally {
  for (const fn of cleanup.reverse()) await fn().catch((e) => console.error("cleanup:", e instanceof Error ? e.message : e));
  await db.$disconnect();
  console.log(failed ? "RESULT: FAILED" : "RESULT: OK");
  process.exit(failed ? 1 : 0);
}
