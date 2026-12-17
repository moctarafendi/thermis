import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as oidc from "openid-client";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ID_TOKEN_ONLY_PLACEHOLDER, fillMissingAccessToken } from "../src/infrastructure/b2c-token-response.js";

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json; charset=utf-8" }, ...init });

describe("fillMissingAccessToken (unit)", () => {
  it("adds a placeholder access_token to an ID-token-only response", async () => {
    const out = await fillMissingAccessToken(json({ id_token: "a.b.c", token_type: "Bearer", id_token_expires_in: 3600 }));
    const body = (await out.json()) as Record<string, unknown>;
    expect(body.access_token).toBe(ID_TOKEN_ONLY_PLACEHOLDER);
    expect(body.id_token).toBe("a.b.c");
    expect(body.id_token_expires_in).toBe(3600);
  });
  it("defaults token_type to Bearer and treats a null access_token as missing", async () => {
    const body = (await (await fillMissingAccessToken(json({ id_token: "a.b.c", access_token: null }))).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ access_token: ID_TOKEN_ONLY_PLACEHOLDER, token_type: "Bearer" });
  });
  it("leaves a response that already has an access token untouched", async () => {
    const res = json({ id_token: "a.b.c", access_token: "real", token_type: "Bearer" });
    expect(await fillMissingAccessToken(res)).toBe(res);
  });
  it("leaves errors, non-JSON and responses without an id_token untouched", async () => {
    const err = json({ error: "invalid_grant" }, { status: 400 });
    const html = new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    const noId = json({ token_type: "Bearer" });
    expect(await fillMissingAccessToken(err)).toBe(err);
    expect(await fillMissingAccessToken(html)).toBe(html);
    expect(await fillMissingAccessToken(noId)).toBe(noId);
  });
});

describe("B2C ID-token-only response through openid-client", () => {
  let server: http.Server;
  let base = "";
  let idToken = "";

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    server = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/jwks") return void res.end(JSON.stringify({ keys: [jwk] }));
      req.resume();
      // What B2C sends for scope "openid profile email": no access_token.
      res.end(
        JSON.stringify({
          id_token: idToken,
          token_type: "Bearer",
          not_before: 1,
          id_token_expires_in: 3600,
          scope: "openid",
          refresh_token: "r",
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    idToken = await new SignJWT({ nonce: "N", emails: ["budi@example.com"] })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(`${base}/`)
      .setAudience("cid")
      .setSubject("b2c-user-1")
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);
  });
  afterAll(() => void server.close());

  const grant = (withFix: boolean) => {
    const config = new oidc.Configuration(
      { issuer: `${base}/`, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/t`, jwks_uri: `${base}/jwks` },
      "cid",
      undefined,
      oidc.ClientSecretPost("secret"),
    );
    oidc.allowInsecureRequests(config);
    if (withFix) {
      config[oidc.customFetch] = (async (url: string, options: oidc.CustomFetchOptions) => {
        const res = await fetch(url, options as RequestInit);
        return String(url) === `${base}/t` ? fillMissingAccessToken(res) : res;
      }) as unknown as oidc.CustomFetch;
    }
    return oidc.authorizationCodeGrant(config, new URL("http://localhost:3001/federation/callback/astra-b2c?state=S&code=C"), {
      expectedState: "S",
      expectedNonce: "N",
      idTokenExpected: true,
    });
  };

  it("fails with OAUTH_INVALID_RESPONSE without the fix (the reported error)", async () => {
    await expect(grant(false)).rejects.toMatchObject({ code: "OAUTH_INVALID_RESPONSE", message: "invalid response encountered" });
  });
  it("validates the ID token and signs the user in with the fix", async () => {
    const tokens = await grant(true);
    expect(tokens.claims()).toMatchObject({ sub: "b2c-user-1", aud: "cid", nonce: "N" });
  });
});
