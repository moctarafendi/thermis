// DEVELOPMENT ONLY. Simulates an upstream corporate IdP (Azure AD / B2C) for federation tests.
// Only the accounts in users.json exist; each has its own (deliberately simple) password.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import Provider from "oidc-provider";

// Dummy directory (users.json): a "maya.co.id" workforce and "gmail.com" external accounts.
// Sign in with the full e-mail address and that user's password (see users.json).
const directory = new Map(JSON.parse(readFileSync(new URL("./users.json", import.meta.url), "utf8")).map((u) => [u.email, u]));

const port = Number(process.env.MOCK_IDP_PORT ?? 5556);
const issuer = `http://localhost:${port}`;
const secret = process.env.MOCK_IDP_CLIENT_SECRET;
// One upstream client serves several Thermis providers (one callback per provider slug).
const redirects = (
  process.env.MOCK_IDP_REDIRECT_URIS ??
  process.env.MOCK_IDP_REDIRECT_URI ??
  "http://localhost:3001/federation/callback/mock-corp,http://localhost:3001/federation/callback/maya-workforce,http://localhost:3001/federation/callback/external-accounts"
).split(",");
if (!secret) throw new Error("MOCK_IDP_CLIENT_SECRET is required");

const provider = new Provider(issuer, {
  clients: [
    {
      client_id: "thermis-federation",
      client_secret: secret,
      redirect_uris: redirects,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_post",
    },
  ],
  pkce: { required: () => true },
  scopes: ["openid", "email", "profile", "groups", "roles"],
  claims: {
    openid: ["sub"],
    email: ["email", "email_verified"],
    profile: ["name", "given_name", "family_name", "preferred_username"],
    groups: ["groups", "roles"],
  },
  conformIdTokenClaims: false,
  features: { devInteractions: { enabled: false } },
  interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
  cookies: { keys: [secret] },
  // Only accounts in users.json exist (like a user that is missing in Azure AD / B2C: sign-in fails).
  async findAccount(_ctx, id) {
    const known = directory.get(String(id).trim().toLowerCase());
    if (!known) return undefined;
    return {
      accountId: known.email,
      async claims() {
        return {
          sub: `mock-${known.email}`,
          email: known.email,
          email_verified: true,
          name: `${known.given_name} ${known.family_name}`,
          given_name: known.given_name,
          family_name: known.family_name,
          preferred_username: known.email,
          groups: [known.department],
          roles: [known.title],
        };
      },
    };
  },
});
provider.proxy = false;

// ───────── sign-in screen (replaces oidc-provider's devInteractions, which accepts any password) ─────────
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const page = (res, status, body) => {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in</title>
<style>body{font:15px system-ui,sans-serif;background:#f3f4f6;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:28px;width:340px}h1{font-size:20px;margin:0 0 4px}p{color:#6b7280;margin:0 0 16px;font-size:13px}
input{width:100%;box-sizing:border-box;padding:10px;border:1px solid #d1d5db;border-radius:8px;margin-bottom:10px;font:inherit}
button{width:100%;padding:10px;border:0;border-radius:8px;background:#2563eb;color:#fff;font:inherit;font-weight:600;cursor:pointer}
.err{background:#fef2f2;color:#b91c1c;border-radius:8px;padding:8px 10px;margin-bottom:10px;font-size:13px}a{display:block;text-align:center;margin-top:12px;font-size:13px;color:#6b7280}</style>
<main>${body}</main>`);
};
const loginForm = (
  uid,
  login,
  error,
) => `<h1>Sign in</h1><p>Mock directory (dev only)</p>${error ? `<div class="err">${esc(error)}</div>` : ""}
<form method="post" action="/interaction/${esc(uid)}/login"><input name="login" type="email" placeholder="email" value="${esc(login)}" required autofocus>
<input name="password" type="password" placeholder="password" required><button>Sign in</button></form>
<form method="post" action="/interaction/${esc(uid)}/abort"><a href="#" onclick="this.closest('form').submit();return false">Cancel</a></form>`;

const readForm = (req) =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(data))));
  });

async function interaction(req, res) {
  const [, , uid, action] = new URL(req.url, issuer).pathname.split("/");
  const details = await provider.interactionDetails(req, res);
  if (req.method === "GET") {
    if (details.prompt.name === "login") return page(res, 200, loginForm(uid, details.params.login_hint ?? "", ""));
    // consent: this mock grants whatever Thermis asks for, without a screen
    const { prompt, params, session, grantId } = details;
    const grant = grantId
      ? await provider.Grant.find(grantId)
      : new provider.Grant({ accountId: session.accountId, clientId: params.client_id });
    if (prompt.details.missingOIDCScope) grant.addOIDCScope(prompt.details.missingOIDCScope.join(" "));
    if (prompt.details.missingOIDCClaims) grant.addOIDCClaims(prompt.details.missingOIDCClaims);
    return provider.interactionFinished(req, res, { consent: { grantId: await grant.save() } }, { mergeWithLastSubmission: true });
  }
  if (action === "abort")
    return provider.interactionFinished(
      req,
      res,
      { error: "access_denied", error_description: "User cancelled the sign-in" },
      { mergeWithLastSubmission: false },
    );
  if (action === "login") {
    const form = await readForm(req);
    const login = String(form.login ?? "")
      .trim()
      .toLowerCase();
    const user = directory.get(login);
    if (!user || user.password !== form.password) return page(res, 401, loginForm(uid, login, "Wrong e-mail or password."));
    return provider.interactionFinished(req, res, { login: { accountId: user.email } }, { mergeWithLastSubmission: false });
  }
  res.writeHead(404).end();
}

const callback = provider.callback();
createServer((req, res) => {
  if (new URL(req.url, issuer).pathname.startsWith("/interaction/")) {
    interaction(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) page(res, 400, `<h1>Sign-in expired</h1><p>Start again from the application.</p>`);
    });
    return;
  }
  callback(req, res);
}).listen(port, "127.0.0.1", () => console.log(`mock IdP (dev only) at ${issuer}`));
