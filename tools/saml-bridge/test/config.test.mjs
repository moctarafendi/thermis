import { test } from "node:test";
import assert from "node:assert/strict";
import { configFromEnv } from "../src/config.mjs";
import { keyPair } from "./helpers/keys.mjs";

const base = () => ({
  SAML_PUBLIC_URL: "https://id.thermis.test/",
  THERMIS_INTERNAL_API_URL: "http://api:4001",
  INTERNAL_SERVICE_TOKEN: "t".repeat(40),
  SAML_SIGNING_KEY_FILE: keyPair("cfg").keyFile,
  SAML_SIGNING_CERT_FILE: keyPair("cfg").certFile,
  SAML_TRANSACTION_SECRET: "t".repeat(32),
});

test("defaults: issuer = public URL, internal URL = issuer, token audience = Hydra's /oauth2/token, client key = signing key", () => {
  const c = configFromEnv(base());
  assert.equal(c.publicUrl, "https://id.thermis.test");
  assert.equal(c.oidcIssuer, "https://id.thermis.test");
  assert.equal(c.oidcInternalUrl, "https://id.thermis.test");
  assert.equal(c.oidcTokenAudience, "https://id.thermis.test/oauth2/token");
  assert.equal(c.internalApiUrl, "http://api:4001");
  assert.equal(c.clientKey, c.privateKey);
  assert.equal(c.spRefreshMs, 30_000);
  assert.equal(c.port, 4600);
  assert.equal(c.wantAuthnRequestsSigned, true);
  assert.match(c.privateKey, /BEGIN PRIVATE KEY/);
});

test("inline PEM with escaped newlines, separate client key, overrides", () => {
  const { privateKey, signingCert } = keyPair("cfg");
  const other = keyPair("cfg-client").privateKey;
  const env = {
    ...base(),
    SAML_SIGNING_KEY_FILE: "",
    SAML_SIGNING_CERT_FILE: "",
    SAML_SIGNING_KEY: privateKey.replace(/\n/g, "\\n"),
    SAML_SIGNING_CERT: signingCert,
    OIDC_CLIENT_KEY: other,
    OIDC_INTERNAL_URL: "http://gateway:4444",
    OIDC_TOKEN_AUDIENCE: "http://hydra:4444/oauth2/token",
    SP_REFRESH_SECONDS: "10",
    SAML_WANT_AUTHN_REQUESTS_SIGNED: "false",
  };
  const c = configFromEnv(env);
  assert.equal(c.privateKey, privateKey.trim());
  assert.equal(c.clientKey, other.trim());
  assert.equal(c.oidcInternalUrl, "http://gateway:4444");
  assert.equal(c.oidcTokenAudience, "http://hydra:4444/oauth2/token");
  assert.equal(c.spRefreshMs, 10_000);
  assert.equal(c.wantAuthnRequestsSigned, false);
});

test("every missing requirement is reported at once", () => {
  assert.throws(
    () => configFromEnv({}),
    (err) =>
      [
        "SAML_PUBLIC_URL",
        "THERMIS_INTERNAL_API_URL",
        "INTERNAL_SERVICE_TOKEN",
        "SAML_TRANSACTION_SECRET",
        "SAML_SIGNING_KEY",
        "SAML_SIGNING_CERT",
      ].every((n) => err.message.includes(n)),
  );
});

test("short transaction secret, bad URL and bad lifetime are rejected", () => {
  assert.throws(() => configFromEnv({ ...base(), SAML_TRANSACTION_SECRET: "short" }), /at least 32/);
  assert.throws(() => configFromEnv({ ...base(), SAML_PUBLIC_URL: "ftp://x" }), /SAML_PUBLIC_URL/);
  assert.throws(() => configFromEnv({ ...base(), THERMIS_INTERNAL_API_URL: "nope" }), /THERMIS_INTERNAL_API_URL/);
  assert.throws(() => configFromEnv({ ...base(), SAML_ASSERTION_LIFETIME_SECONDS: "0" }), /SAML_ASSERTION_LIFETIME_SECONDS/);
});

test("OIDC_TIMEOUT_SECONDS: 10 s by default (the value that was fixed in code), configurable, never 0", () => {
  assert.equal(configFromEnv(base()).oidcTimeoutMs, 10_000);
  assert.equal(configFromEnv({ ...base(), OIDC_TIMEOUT_SECONDS: "25" }).oidcTimeoutMs, 25_000);
  assert.throws(() => configFromEnv({ ...base(), OIDC_TIMEOUT_SECONDS: "0" }), /OIDC_TIMEOUT_SECONDS/);
});
