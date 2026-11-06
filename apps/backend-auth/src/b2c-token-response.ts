/**
 * Azure AD B2C returns only an ID token (no `access_token`) from the token endpoint unless the
 * authorization request includes a resource scope. openid-client requires an `access_token` in
 * every authorization-code response and otherwise fails with OAUTH_INVALID_RESPONSE, so a B2C
 * provider with the default scopes (`openid profile email`) can never sign anyone in.
 *
 * Thermis never uses the upstream access token (Hydra issues the tokens the application receives),
 * so for B2C we add an inert placeholder to an ID-token-only response and let the normal ID token
 * validation (signature, issuer, audience, nonce, expiry) run unchanged.
 */
export const ID_TOKEN_ONLY_PLACEHOLDER = "id-token-only";

export async function fillMissingAccessToken(res: Response): Promise<Response> {
  if (res.status !== 200) return res;
  if (!/\bjson\b/i.test(res.headers.get("content-type") ?? "")) return res;

  let body: unknown;
  try {
    body = JSON.parse(await res.clone().text());
  } catch {
    return res;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return res;
  const o = body as Record<string, unknown>;
  if (typeof o.id_token !== "string" || o.id_token === "") return res;
  if (typeof o.access_token === "string" && o.access_token !== "") return res;

  const patched = {
    ...o,
    access_token: ID_TOKEN_ONLY_PLACEHOLDER,
    token_type: typeof o.token_type === "string" && o.token_type !== "" ? o.token_type : "Bearer",
  };
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(JSON.stringify(patched), { status: 200, statusText: res.statusText, headers });
}
