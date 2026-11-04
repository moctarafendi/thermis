// DEVELOPMENT ONLY. Simulates an upstream corporate IdP for federation tests.
// Any username is accepted on the dev login screen; claims are derived from it.
import Provider from "oidc-provider";

const port = Number(process.env.MOCK_IDP_PORT ?? 5556);
const issuer = `http://localhost:${port}`;
const secret = process.env.MOCK_IDP_CLIENT_SECRET;
const redirect = process.env.MOCK_IDP_REDIRECT_URI ?? "http://localhost:3001/federation/callback/mock-corp";
if (!secret) throw new Error("MOCK_IDP_CLIENT_SECRET is required");

const provider = new Provider(issuer, {
  clients: [
    {
      client_id: "thermis-federation",
      client_secret: secret,
      redirect_uris: [redirect],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_post",
    },
  ],
  pkce: { required: () => true },
  scopes: ["openid", "email", "profile", "groups"],
  claims: { openid: ["sub"], email: ["email", "email_verified"], profile: ["name", "given_name", "family_name"], groups: ["groups"] },
  conformIdTokenClaims: false,
  features: { devInteractions: { enabled: true } },
  cookies: { keys: [secret] },
  async findAccount(_ctx, id) {
    const login = String(id).toLowerCase().replace(/[^a-z0-9.]/g, "");
    return {
      accountId: login,
      async claims() {
        return { sub: `mock-${login}`, email: `${login}@mock-corp.test`, email_verified: true, name: `${login[0]?.toUpperCase()}${login.slice(1)} Mock`, given_name: login, family_name: "Mock", groups: ["engineering", "fleet"] };
      },
    };
  },
});
provider.proxy = false;
provider.listen(port, "127.0.0.1", () => console.log(`mock IdP (dev only) at ${issuer}`));
