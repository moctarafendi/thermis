import { connect as tlsConnect, type ConnectionOptions } from "node:tls";
import { lookup as dnsLookup } from "node:dns/promises";
import type { DiscoveredMetadata, ProviderCheck } from "@thermis/shared";
import {
  assertFetchableUrl,
  assertProxiedHost,
  connectViaProxy,
  isPublicAddress,
  proxyFor,
  safeFetch,
  safeFetchJson,
  SafeFetchError,
  type SafeFetchOptions,
} from "./safe-fetch";

/**
 * What the provider adapter expects the discovered metadata to look like.
 * Discovery documents are never trusted blindly: the issuer and every endpoint host
 * must satisfy the adapter's expectation before anything is stored.
 */
export interface MetadataExpectation {
  /** Returns null when the issuer is acceptable, otherwise a human readable reason. */
  validateIssuer: (issuer: string) => string | null;
  /** Hosts endpoints may live on. Empty array = must equal the issuer host. */
  allowedEndpointHosts: string[];
}

const pass = (id: string, label: string, detail: string): ProviderCheck => ({ id, label, status: "pass", detail });
const fail = (id: string, label: string, detail: string): ProviderCheck => ({ id, label, status: "fail", detail });
const warn = (id: string, label: string, detail: string): ProviderCheck => ({ id, label, status: "warn", detail });
const skip = (id: string, label: string, detail: string): ProviderCheck => ({ id, label, status: "skip", detail });

type RawMetadata = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export interface DiscoveryResult {
  metadata: DiscoveredMetadata | null;
  checks: ProviderCheck[];
}

export async function discoverMetadata(
  discoveryUrl: string,
  expectation: MetadataExpectation,
  fetchOpts: SafeFetchOptions,
): Promise<DiscoveryResult> {
  const checks: ProviderCheck[] = [];
  let raw: RawMetadata;
  try {
    const res = await safeFetchJson<RawMetadata>(discoveryUrl, fetchOpts);
    raw = res.json;
    if (!raw || typeof raw !== "object") throw new SafeFetchError("Discovery document is not a JSON object", "NETWORK");
    checks.push(
      pass("discovery", "Discovery metadata", `Fetched ${new URL(discoveryUrl).host} over ${res.tls ? "TLS" : "plain HTTP (dev only)"}`),
    );
  } catch (err) {
    checks.push(fail("discovery", "Discovery metadata", describe(err)));
    return { metadata: null, checks };
  }
  return validateMetadata(raw, discoveryUrl, expectation, fetchOpts, checks);
}

export function validateMetadata(
  raw: RawMetadata,
  discoveryUrl: string,
  expectation: MetadataExpectation,
  fetchOpts: SafeFetchOptions,
  checks: ProviderCheck[] = [],
): DiscoveryResult {
  const issuer = str(raw.issuer);
  if (!issuer) {
    checks.push(fail("issuer", "Issuer consistency", "Metadata has no issuer"));
    return { metadata: null, checks };
  }
  const issuerProblem = expectation.validateIssuer(issuer);
  let issuerHost: string;
  try {
    issuerHost = assertFetchableUrl(issuer, fetchOpts).hostname;
  } catch (err) {
    checks.push(fail("issuer", "Issuer consistency", `Issuer ${issuer}: ${describe(err)}`));
    return { metadata: null, checks };
  }
  if (issuerProblem) {
    checks.push(fail("issuer", "Issuer consistency", `Issuer ${issuer} rejected: ${issuerProblem}`));
    return { metadata: null, checks };
  }
  checks.push(pass("issuer", "Issuer consistency", issuer));

  const allowedHosts = new Set([issuerHost, ...expectation.allowedEndpointHosts.map((h) => h.toLowerCase())]);
  const endpoint = (key: string, label: string, required: boolean): string | null => {
    const value = str(raw[key]);
    if (!value) {
      checks.push(required ? fail(key, label, "Missing from metadata") : skip(key, label, "Not advertised"));
      return null;
    }
    try {
      const url = assertFetchableUrl(value, fetchOpts);
      if (!allowedHosts.has(url.hostname.toLowerCase())) {
        checks.push(fail(key, label, `Host ${url.hostname} is not an expected host for this provider`));
        return null;
      }
    } catch (err) {
      checks.push(fail(key, label, `${value}: ${describe(err)}`));
      return null;
    }
    checks.push(pass(key, label, value));
    return value;
  };

  const authorizationEndpoint = endpoint("authorization_endpoint", "Authorization endpoint", true);
  const tokenEndpoint = endpoint("token_endpoint", "Token endpoint", true);
  const jwksUri = endpoint("jwks_uri", "JWKS endpoint", true);
  const userinfoEndpoint = endpoint("userinfo_endpoint", "UserInfo endpoint", false);
  const endSessionEndpoint = str(raw.end_session_endpoint);

  const responseTypes = strArr(raw.response_types_supported);
  if (!responseTypes.includes("code"))
    checks.push(fail("response_types", "Authorization code flow", "Provider does not advertise response_type=code"));
  else checks.push(pass("response_types", "Authorization code flow", "response_type=code supported"));

  const algs = strArr(raw.id_token_signing_alg_values_supported);
  const asymmetric = algs.filter((a) => /^(RS|PS|ES)(256|384|512)$/.test(a));
  if (asymmetric.length === 0)
    checks.push(fail("signing_algs", "ID token signing", `No asymmetric signing algorithm advertised (${algs.join(", ") || "none"})`));
  else checks.push(pass("signing_algs", "ID token signing", asymmetric.join(", ")));

  const pkce = strArr(raw.code_challenge_methods_supported);
  if (pkce.includes("S256")) checks.push(pass("pkce", "PKCE (S256)", "Supported"));
  else
    checks.push(
      warn("pkce", "PKCE (S256)", "S256 is not advertised in code_challenge_methods_supported; verify the provider honours PKCE"),
    );

  if (!authorizationEndpoint || !tokenEndpoint || !jwksUri || !responseTypes.includes("code") || asymmetric.length === 0) {
    return { metadata: null, checks };
  }

  return {
    checks,
    metadata: {
      issuer,
      discoveryUrl,
      authorizationEndpoint,
      tokenEndpoint,
      jwksUri,
      userinfoEndpoint,
      endSessionEndpoint: endSessionEndpoint && safeUrl(endSessionEndpoint, fetchOpts) ? endSessionEndpoint : null,
      scopesSupported: strArr(raw.scopes_supported),
      responseTypesSupported: responseTypes,
      codeChallengeMethodsSupported: pkce,
      tokenEndpointAuthMethodsSupported: strArr(raw.token_endpoint_auth_methods_supported),
      idTokenSigningAlgValuesSupported: algs,
    },
  };
}

function safeUrl(v: string, opts: SafeFetchOptions): boolean {
  try {
    assertFetchableUrl(v, opts);
    return true;
  } catch {
    return false;
  }
}

/** JWKS must contain usable public signing keys and no private material. */
export async function checkJwks(jwksUri: string, fetchOpts: SafeFetchOptions): Promise<ProviderCheck> {
  const label = "JWKS signing keys";
  try {
    const { json } = await safeFetchJson<{ keys?: Record<string, unknown>[] }>(jwksUri, fetchOpts);
    const keys = Array.isArray(json.keys) ? json.keys : [];
    if (keys.length === 0) return fail("jwks", label, "JWKS contains no keys");
    const priv = keys.filter((k) => ["d", "p", "q", "dp", "dq", "qi", "k"].some((f) => f in k));
    if (priv.length) return fail("jwks", label, "JWKS exposes private or symmetric key material");
    const signing = keys.filter((k) => (k.use === undefined || k.use === "sig") && (k.kty === "RSA" || k.kty === "EC"));
    if (signing.length === 0) return fail("jwks", label, "No RSA/EC signing keys found");
    const missingKid = signing.filter((k) => typeof k.kid !== "string").length;
    const detail = `${signing.length} signing key(s)${missingKid ? `, ${missingKid} without kid` : ""}`;
    return missingKid ? warn("jwks", label, detail) : pass("jwks", label, detail);
  } catch (err) {
    return fail("jwks", label, describe(err));
  }
}

/** Opens a TLS connection (with SSRF-guarded resolution) and inspects the certificate. */
/** `tlsOptions.ca` exists for tests; production callers use the platform trust store (plus NODE_EXTRA_CA_CERTS). */
export async function checkTls(url: string, fetchOpts: SafeFetchOptions, tlsOptions: { ca?: string } = {}): Promise<ProviderCheck> {
  const label = "TLS certificate";
  let target: URL;
  try {
    target = assertFetchableUrl(url, fetchOpts);
  } catch (err) {
    return fail("tls", label, describe(err));
  }
  if (target.protocol !== "https:") return warn("tls", label, "Plain HTTP endpoint (development only)");
  let viaProxy = false;
  try {
    const port = Number(target.port || 443);
    const proxy = proxyFor(target, fetchOpts);
    viaProxy = !!proxy;
    let connectOpts: ConnectionOptions;
    if (proxy) {
      // The proxy resolves DNS, so the address check below cannot run; assertProxiedHost applies the host policy instead.
      assertProxiedHost(target, fetchOpts, proxy);
      connectOpts = { socket: await connectViaProxy(proxy.uri, target.hostname, port), servername: target.hostname, timeout: 5_000 };
    } else {
      const addrs = await dnsLookup(target.hostname, { all: true });
      const addr = addrs.find((a) => isPublicAddress(a.address));
      if (!addr || addrs.some((a) => !isPublicAddress(a.address))) return fail("tls", label, "Host resolves to a non-public address");
      connectOpts = { host: addr.address, port, servername: target.hostname, timeout: 5_000 };
    }
    if (tlsOptions.ca) connectOpts.ca = tlsOptions.ca;
    const cert = await new Promise<{ validTo: Date; issuer: string; subject: string }>((resolve, reject) => {
      const socket = tlsConnect(connectOpts, () => {
        const c = socket.getPeerCertificate();
        socket.end();
        if (!socket.authorized) return reject(new Error(`Certificate not trusted: ${socket.authorizationError}`));
        resolve({
          validTo: new Date(c.valid_to),
          issuer: c.issuer?.O ?? c.issuer?.CN ?? "unknown",
          subject: c.subject?.CN ?? target.hostname,
        });
      });
      socket.on("timeout", () => socket.destroy(new Error("TLS handshake timed out")));
      socket.on("error", reject);
    });
    const days = Math.floor((cert.validTo.getTime() - Date.now()) / 86_400_000);
    const detail = `${cert.subject}, issued by ${cert.issuer}, expires in ${days} day(s)${proxy ? `, checked through proxy ${new URL(proxy.uri).host}` : ""}`;
    if (days < 0) return fail("tls", label, `Expired: ${detail}`);
    if (days < 14) return warn("tls", label, detail);
    return pass("tls", label, detail);
  } catch (err) {
    const msg = describe(err);
    const hint =
      viaProxy && /certificate|self[- ]signed/i.test(msg) ? " (if the proxy inspects TLS, trust its CA with NODE_EXTRA_CA_CERTS)" : "";
    return fail("tls", label, msg + hint);
  }
}

/**
 * Verifies client credentials without user interaction: exchanges a deliberately
 * invalid authorization code. Servers authenticate the client before validating the
 * grant, so `invalid_grant` proves the credentials are accepted while `invalid_client`
 * proves they are not. No token can be issued by this request.
 */
export async function checkClientCredentials(
  tokenEndpoint: string,
  clientId: string,
  clientSecret: string | null,
  authMethod: string,
  redirectUri: string,
  fetchOpts: SafeFetchOptions,
): Promise<ProviderCheck> {
  const label = "Client credentials";
  if (!clientSecret || authMethod === "none") return skip("client_credentials", label, "Public client; no secret to verify");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: "thermis-connection-test-invalid-code",
    redirect_uri: redirectUri,
  });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (authMethod === "client_secret_basic") {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
  } else {
    body.set("client_id", clientId);
    body.set("client_secret", clientSecret);
  }
  try {
    const res = await safeFetch(tokenEndpoint, { method: "POST", headers, body: body.toString() }, fetchOpts);
    const text = await res.text();
    let error = "";
    let description = "";
    try {
      const j = JSON.parse(text) as { error?: string; error_description?: string };
      error = j.error ?? "";
      description = (j.error_description ?? "").split(/\r?\n/)[0]!.slice(0, 200);
    } catch {
      /* not JSON */
    }
    if (error === "invalid_grant") return pass("client_credentials", label, "Client authenticated (test code rejected as expected)");
    if (error === "invalid_client" || error === "unauthorized_client" || res.status === 401) {
      return fail("client_credentials", label, `Client authentication failed${description ? `: ${description}` : ""}`);
    }
    return warn("client_credentials", label, `Inconclusive response (HTTP ${res.status}${error ? `, ${error}` : ""})`);
  } catch (err) {
    return fail("client_credentials", label, describe(err));
  }
}

export function checkScopes(configured: string[], supported: string[]): ProviderCheck {
  const label = "Required OIDC scopes";
  if (!configured.includes("openid")) return fail("scopes", label, "'openid' scope is not configured");
  if (supported.length === 0) return warn("scopes", label, "Provider does not advertise scopes_supported");
  const missing = configured.filter((s) => !supported.includes(s) && !s.includes("/") && !s.includes(":"));
  if (missing.length) return warn("scopes", label, `Not advertised by provider: ${missing.join(", ")}`);
  return pass("scopes", label, configured.join(" "));
}

export function describe(err: unknown): string {
  if (err instanceof SafeFetchError) return err.message;
  if (err instanceof Error) return err.message.slice(0, 300);
  return "Unknown error";
}
