// A minimal OpenID Provider for the bridge's tests: discovery, authorize (signs the user in at once and
// redirects back), token (code + PKCE + private_key_jwt against `clientJwksUri`, like Hydra with the
// clients' jwks_uri; the assertion's aud must be <issuer>/oauth2/token), userinfo, JWKS. The issuer is
// http://localhost:<port>; the bridge reaches it as http://127.0.0.1:<port> (OIDC_INTERNAL_URL), so
// the tests can tell which address each call used.
import http from "node:http";
import { createHash, createPublicKey, createSign, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";

/** `clients`: Set of registered client IDs (mutable). `clientJwksUri`: set once the bridge listens. */
export async function startFakeOp({ clients = new Set() } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = "test-key";
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" };
  const codes = new Map();
  const op = {
    user: { sub: "user-1", email: "alice@thermis.test", name: "Alice Test", given_name: "Alice", family_name: "Test", groups: ["a", "b"] },
    nextError: null, // e.g. "access_denied": the next authorize answers with this error
    authorizeRequests: [],
    tokenHosts: [],
    tokenClients: [],
    tokenRequestIds: [],
    clients,
    clientJwksUri: null,
  };
  const usedJti = new Set();
  async function verifyClientAssertion(form) {
    if (form.client_assertion_type !== "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" || !form.client_assertion) return null;
    const [h, p, sig] = form.client_assertion.split(".");
    const header = JSON.parse(Buffer.from(h, "base64url"));
    const claims = JSON.parse(Buffer.from(p, "base64url"));
    const { keys } = await (await fetch(op.clientJwksUri)).json();
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk || header.alg !== "RS256") return null;
    if (
      !createVerify("RSA-SHA256")
        .update(`${h}.${p}`)
        .verify(createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(sig, "base64url"))
    )
      return null;
    if (
      claims.iss !== claims.sub ||
      claims.aud !== `${op.issuer}/oauth2/token` ||
      claims.exp < Date.now() / 1000 ||
      usedJti.has(claims.jti)
    )
      return null;
    usedJti.add(claims.jti);
    return clients.has(claims.iss) ? claims.iss : null;
  }
  const sign = (claims) => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const input = `${enc({ alg: "RS256", typ: "JWT", kid })}.${enc(claims)}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
  };
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, op.issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      return send(res, 200, {
        issuer: op.issuer,
        authorization_endpoint: `${op.issuer}/connect/authorize`,
        token_endpoint: `${op.issuer}/connect/token`,
        userinfo_endpoint: `${op.issuer}/connect/userinfo`,
        jwks_uri: `${op.issuer}/.well-known/openid-configuration/jwks`,
      });
    }
    if (url.pathname === "/.well-known/openid-configuration/jwks") return send(res, 200, { keys: [jwk] });
    if (url.pathname === "/connect/authorize") {
      const q = Object.fromEntries(url.searchParams);
      op.authorizeRequests.push(q);
      if (!clients.has(q.client_id)) return send(res, 400, { error: "invalid_client" });
      const back = new URL(q.redirect_uri);
      back.searchParams.set("state", q.state);
      if (op.nextError) {
        back.searchParams.set("error", op.nextError);
        op.nextError = null;
      } else {
        const code = randomBytes(16).toString("hex");
        codes.set(code, { ...q, user: { ...op.user } });
        back.searchParams.set("code", code);
      }
      res.writeHead(302, { location: back.href }).end();
      return;
    }
    if (url.pathname === "/connect/token" && req.method === "POST") {
      op.tokenHosts.push(req.headers.host);
      op.tokenRequestIds.push(req.headers["x-request-id"]);
      let body = "";
      for await (const c of req) body += c;
      const form = Object.fromEntries(new URLSearchParams(body));
      const clientId = await verifyClientAssertion(form).catch(() => null);
      if (!clientId) return send(res, 401, { error: "invalid_client" });
      op.tokenClients.push(clientId);
      const grant = codes.get(form.code);
      codes.delete(form.code);
      if (grant && grant.client_id !== clientId) return send(res, 400, { error: "invalid_grant" });
      const challenge = createHash("sha256")
        .update(form.code_verifier ?? "")
        .digest("base64url");
      if (!grant || grant.redirect_uri !== form.redirect_uri || grant.code_challenge !== challenge)
        return send(res, 400, { error: "invalid_grant" });
      const now = Math.floor(Date.now() / 1000);
      const at = `at-${randomBytes(16).toString("hex")}`;
      codes.set(at, grant); // access token -> user
      return send(res, 200, {
        access_token: at,
        token_type: "bearer",
        id_token: sign({
          iss: op.issuer,
          aud: [clientId],
          sub: grant.user.sub,
          nonce: grant.nonce,
          iat: now,
          exp: now + 300,
          auth_time: now - 5,
          sid: "session-1",
        }),
      });
    }
    if (url.pathname === "/connect/userinfo") {
      const grant = codes.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
      if (!grant) return send(res, 401, { error: "invalid_token" });
      return send(res, 200, grant.user);
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  op.issuer = `http://localhost:${port}`;
  op.internalUrl = `http://127.0.0.1:${port}`;
  op.close = () => server.close();
  return op;
}
