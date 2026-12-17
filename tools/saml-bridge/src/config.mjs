// Configuration from the environment. Everything the bridge cannot run without is checked at start-up,
// so a misconfigured container fails at once with a clear message instead of on the first sign-in.
import { readFileSync } from "node:fs";

/** A PEM value from VAR (inline) or VAR_FILE (path). */
function pem(env, name) {
  const file = env[`${name}_FILE`];
  const value = file ? readFileSync(file, "utf8") : env[name];
  return value ? String(value).replace(/\\n/g, "\n").trim() : "";
}

const url = (value, name) => {
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
    return u.href.replace(/\/$/, "");
  } catch {
    throw new Error(`${name} must be an http(s) URL (got ${JSON.stringify(value ?? "")})`);
  }
};

const seconds = (value, fallback, name) => {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number of seconds`);
  return n;
};

export function configFromEnv(env = process.env) {
  const errors = [];
  const req = (name) => {
    const v = env[name];
    if (v === undefined || v === "") errors.push(`${name} is required`);
    return v ?? "";
  };
  const publicUrl = req("SAML_PUBLIC_URL");
  const oidcIssuer = env.OIDC_ISSUER || publicUrl;
  const config = {
    port: Number(env.PORT ?? 4600),
    host: env.HOST ?? "0.0.0.0",
    publicUrl,
    oidcIssuer,
    oidcInternalUrl: env.OIDC_INTERNAL_URL || oidcIssuer,
    // Hydra checks the client assertion's aud against its own token URL (/oauth2/token), not /connect/token.
    oidcTokenAudience: env.OIDC_TOKEN_AUDIENCE || "",
    scopes: env.OIDC_SCOPES || "openid email profile",
    internalApiUrl: req("THERMIS_INTERNAL_API_URL"),
    serviceToken: req("INTERNAL_SERVICE_TOKEN"),
    spRefreshMs: seconds(env.SP_REFRESH_SECONDS, 30, "SP_REFRESH_SECONDS") * 1000,
    privateKey: pem(env, "SAML_SIGNING_KEY"),
    signingCert: pem(env, "SAML_SIGNING_CERT"),
    // Key the bridge authenticates to Thermis with (private_key_jwt, published at /saml/jwks).
    clientKey: pem(env, "OIDC_CLIENT_KEY"),
    transactionSecret: req("SAML_TRANSACTION_SECRET"),
    wantAuthnRequestsSigned: env.SAML_WANT_AUTHN_REQUESTS_SIGNED !== "false",
    assertionLifetimeMs: seconds(env.SAML_ASSERTION_LIFETIME_SECONDS, 300, "SAML_ASSERTION_LIFETIME_SECONDS") * 1000,
    transactionLifetimeMs: seconds(env.SAML_TRANSACTION_SECONDS, 600, "SAML_TRANSACTION_SECONDS") * 1000,
    // Each call to the OIDC issuer (discovery, token, userinfo, JWKS) gives up after this long.
    oidcTimeoutMs: seconds(env.OIDC_TIMEOUT_SECONDS, 10, "OIDC_TIMEOUT_SECONDS") * 1000,
  };
  if (!config.privateKey) errors.push("SAML_SIGNING_KEY or SAML_SIGNING_KEY_FILE is required");
  if (!config.signingCert) errors.push("SAML_SIGNING_CERT or SAML_SIGNING_CERT_FILE is required");
  if (config.transactionSecret && config.transactionSecret.length < 32)
    errors.push("SAML_TRANSACTION_SECRET must be at least 32 characters");
  if (errors.length) throw new Error(`saml-bridge configuration: ${errors.join("; ")}`);
  config.publicUrl = url(config.publicUrl, "SAML_PUBLIC_URL");
  config.oidcIssuer = url(config.oidcIssuer, "OIDC_ISSUER");
  config.oidcInternalUrl = url(config.oidcInternalUrl, "OIDC_INTERNAL_URL");
  config.internalApiUrl = url(config.internalApiUrl, "THERMIS_INTERNAL_API_URL");
  config.oidcTokenAudience ||= `${config.oidcIssuer}/oauth2/token`;
  config.clientKey ||= config.privateKey; // default: the SAML signing key (see README)
  return config;
}
