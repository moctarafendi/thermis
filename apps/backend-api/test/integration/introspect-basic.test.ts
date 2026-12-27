// /connect/introspect with `Authorization: Basic` (Duende-style resource server) against the real stack:
// the OIDC gateway checks the Basic credentials with a client_credentials request to Hydra, which runs
// the API's token hook (so a disabled application is refused).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<Harness["sessionFor"]>>;

const ISSUER = process.env.IT_OIDC_ISSUER ?? "http://localhost:4444";
const suffix = Date.now().toString(36);

const basic = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
const introspect = (authorization: string, token: string) =>
  fetch(`${ISSUER}/connect/introspect`, {
    method: "POST",
    headers: { authorization, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
  });

describe.skipIf(!integrationEnabled)("gateway: introspection with Basic client credentials", () => {
  let h: Harness;
  let admin: Session;
  const apps: string[] = [];
  let a: { clientId: string; secret: string };
  let b: { clientId: string; secret: string };
  let tokenOfA: string;

  const register = async (name: string) => {
    const reg = await admin.post("/api/applications", {
      general: { name, type: "M2M", owner: "QA", businessDomain: "Ops", environment: "DEVELOPMENT" },
      oauth: { tokenEndpointAuthMethod: "client_secret_basic", grantTypes: ["client_credentials"], scopes: ["customer.read"] },
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    apps.push(reg.body.application.id);
    return { id: reg.body.application.id as string, clientId: reg.body.clientId as string, secret: reg.body.clientSecret as string };
  };

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test");
    a = await register(`IT Introspect Basic A ${suffix}`);
    const disabled = await register(`IT Introspect Basic B ${suffix}`);
    b = disabled;
    const dis = await admin.post(`/api/applications/${disabled.id}/disable`, { reason: "integration test" });
    expect(dis.status, JSON.stringify(dis.body)).toBe(200);

    const res = await supertest(h.env.HYDRA_PUBLIC_URL)
      .post("/oauth2/token")
      .set("authorization", basic(a.clientId, a.secret))
      .type("form")
      .send({ grant_type: "client_credentials", scope: "customer.read" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    tokenOfA = res.body.access_token as string;

    await new Promise((r) => setTimeout(r, 5_500)); // token hook status cache TTL
  }, 30_000);

  afterAll(async () => {
    for (const id of apps) await admin.del(`/api/applications/${id}`);
    await h?.close();
  });

  it("answers active:true for a valid token when the caller authenticates with Basic", async () => {
    const res = await introspect(basic(a.clientId, a.secret), tokenOfA);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.active).toBe(true);
    expect(body.client_id).toBe(a.clientId);
  });

  it("refuses a wrong secret with 401 invalid_client", async () => {
    const res = await introspect(basic(a.clientId, "wrong-secret"), tokenOfA);
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("invalid_client");
  });

  it("refuses a disabled application with 401, not 502", async () => {
    expect((await introspect(basic(b.clientId, b.secret), tokenOfA)).status).toBe(401);
  });
});
