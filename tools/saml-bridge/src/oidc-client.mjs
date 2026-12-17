// The bridge as an OIDC client of Thermis (authorization code + PKCE). Every SAML application has its
// own OAuth client (so its identity providers, policies and audit apply); the bridge authenticates as
// any of them with private_key_jwt, signing with its client key whose public half it publishes at
// /saml/jwks (the clients' jwks_uri). No client secret exists anywhere.
//
// The browser is sent to the PUBLIC authorization endpoint (from discovery). Server-to-server calls
// (discovery, token, userinfo, JWKS) go to OIDC_INTERNAL_URL instead (e.g. http://gateway:4444 in
// docker-compose), because the public host is not always reachable from inside the cluster.
import { createHash, createPrivateKey, createPublicKey, createSign, createVerify, randomBytes } from "node:crypto";
import { currentRequestId, REQUEST_ID_HEADER } from "./request-context.mjs";

const DISCOVERY_TTL_MS = 5 * 60_000;
const JWKS_TTL_MS = 60_000;
const CLOCK_SKEW_S = 60;
const CLIENT_ASSERTION_TTL_S = 60;

const b64url = (buf) => Buffer.from(buf).toString("base64url");

/** The bridge's client key: private key for signing, public JWK (kid = RFC 7638 thumbprint) for /saml/jwks. */
export function clientKeyFromPem(pem) {
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== "rsa") throw new Error("OIDC client key must be an RSA key");
  const { kty, n, e } = createPublicKey(privateKey).export({ format: "jwk" });
  const kid = b64url(createHash("sha256").update(JSON.stringify({ e, kty, n })).digest());
  return { privateKey, kid, publicJwk: { kty, n, e, kid, use: "sig", alg: "RS256" } };
}

/** `timeoutMs`: OIDC_TIMEOUT_SECONDS, per call to the OIDC issuer (discovery, token, userinfo, JWKS). */
export function createOidcClient({ issuer, internalUrl, tokenAudience, clientKey, scopes, redirectUri, timeoutMs, fetchImpl = fetch }) {
  const toInternal = (u) => (u && u.startsWith(issuer) ? internalUrl + u.slice(issuer.length) : u);
  const get = async (u, init = {}) => {
    const headers = { ...(init.headers ?? {}) };
    const requestId = currentRequestId();
    if (requestId) headers[REQUEST_ID_HEADER] = requestId; // the gateway and Hydra log the same id
    const res = await fetchImpl(u, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, body };
  };

  let discovery = null;
  let discoveryAt = 0;
  async function metadata() {
    if (discovery && Date.now() - discoveryAt < DISCOVERY_TTL_MS) return discovery;
    const { ok, status, body } = await get(`${internalUrl}/.well-known/openid-configuration`);
    if (!ok || !body.authorization_endpoint) {
      if (discovery) return discovery; // keep the last good copy while the provider is unavailable
      throw new Error(`OIDC discovery failed (${status})`);
    }
    if (body.issuer !== issuer) throw new Error(`OIDC discovery issuer ${body.issuer} is not OIDC_ISSUER ${issuer}`);
    discovery = body;
    discoveryAt = Date.now();
    return discovery;
  }

  let jwks = null;
  let jwksAt = 0;
  async function signingKey(kid) {
    const find = () => jwks?.keys?.find((k) => k.kid === kid && (k.use ?? "sig") === "sig");
    if (!find() || Date.now() - jwksAt > JWKS_TTL_MS) {
      const { ok, body } = await get(toInternal((await metadata()).jwks_uri));
      if (ok && Array.isArray(body.keys)) {
        jwks = body;
        jwksAt = Date.now();
      }
    }
    const jwk = find();
    if (!jwk) throw new Error("id_token signing key not found in JWKS");
    return createPublicKey({ key: jwk, format: "jwk" });
  }

  /** RFC 7523 client assertion for `clientId`. */
  function clientAssertion(clientId) {
    const now = Math.floor(Date.now() / 1000);
    const enc = (o) => b64url(JSON.stringify(o));
    const input = `${enc({ alg: "RS256", typ: "JWT", kid: clientKey.kid })}.${enc({
      iss: clientId,
      sub: clientId,
      aud: tokenAudience,
      jti: b64url(randomBytes(16)),
      iat: now,
      exp: now + CLIENT_ASSERTION_TTL_S,
    })}`;
    return `${input}.${b64url(createSign("RSA-SHA256").update(input).sign(clientKey.privateKey))}`;
  }

  /** Checks an RS256 ID token: signature, iss, aud, exp, nonce. Returns its claims. */
  async function verifyIdToken(idToken, clientId, nonce) {
    const parts = String(idToken ?? "").split(".");
    if (parts.length !== 3) throw new Error("id_token malformed");
    const [h, p, s] = parts;
    const header = JSON.parse(Buffer.from(h, "base64url"));
    const claims = JSON.parse(Buffer.from(p, "base64url"));
    if (header.alg !== "RS256") throw new Error(`id_token alg ${header.alg} not accepted`);
    const valid = createVerify("RSA-SHA256")
      .update(`${h}.${p}`)
      .verify(await signingKey(header.kid), Buffer.from(s, "base64url"));
    if (!valid) throw new Error("id_token signature invalid");
    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== issuer) throw new Error("id_token iss mismatch");
    if (![].concat(claims.aud).includes(clientId)) throw new Error("id_token aud mismatch");
    if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== clientId) throw new Error("id_token azp mismatch");
    if (!(claims.exp + CLOCK_SKEW_S > now)) throw new Error("id_token expired");
    if (claims.nonce !== nonce) throw new Error("id_token nonce mismatch");
    return claims;
  }

  return {
    metadata,
    jwks: () => ({ keys: [clientKey.publicJwk] }),

    /** Fresh nonce and PKCE verifier for one sign-in (kept in the transaction cookie). */
    newSecrets: () => ({ nonce: b64url(randomBytes(24)), verifier: b64url(randomBytes(32)) }),

    /** Public authorization URL for one sign-in of `clientId`. */
    async authorizationUrl({ clientId, state, nonce, verifier, forceLogin = false, passive = false }) {
      const q = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: scopes,
        state,
        nonce,
        code_challenge: b64url(createHash("sha256").update(verifier).digest()),
        code_challenge_method: "S256",
      });
      if (passive) q.set("prompt", "none");
      else if (forceLogin) q.set("prompt", "login");
      return `${(await metadata()).authorization_endpoint}?${q}`;
    },

    /** Code -> tokens -> verified ID token claims + userinfo (same subject). */
    async redeem({ clientId, code, verifier, nonce }) {
      const meta = await metadata();
      const token = await get(toInternal(meta.token_endpoint), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          client_id: clientId,
          client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: clientAssertion(clientId),
        }),
      });
      if (!token.ok || !token.body.id_token) throw new Error(`token request failed: ${token.body.error ?? token.status}`);
      const idClaims = await verifyIdToken(token.body.id_token, clientId, nonce);
      const ui = await get(toInternal(meta.userinfo_endpoint), { headers: { authorization: `Bearer ${token.body.access_token}` } });
      if (!ui.ok) throw new Error(`userinfo failed (${ui.status})`);
      if (ui.body.sub !== idClaims.sub) throw new Error("userinfo subject differs from the ID token");
      return { idClaims, userinfo: ui.body };
    },
  };
}
