import { afterAll, beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createHarness, integrationEnabled } from "./harness.js";
import { spMetadata } from "../fixtures/saml-metadata.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

describe.skipIf(!integrationEnabled)("SAML applications (SAML bridge service providers)", () => {
  let h: Harness;
  let admin: Awaited<ReturnType<Harness["sessionFor"]>>;
  let idpId: string;
  const created: string[] = [];
  const suffix = Date.now().toString(36);
  const entityId = `https://ul360-${suffix}.example.com/saml`;

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test");
    // local accounts are reserved for the admin portal, so the SAML applications use another provider
    idpId = (
      await h.ctx.db.identityProvider.create({
        data: { name: "IT SAML IdP", slug: `it-saml-${suffix}`, type: "AZURE_AD_B2C", status: "DRAFT" },
      })
    ).id;
  });

  afterAll(async () => {
    for (const id of created) await admin.del(`/api/applications/${id}`);
    if (idpId) await h?.ctx.db.identityProvider.delete({ where: { id: idpId } }).catch(() => undefined);
    await h?.close();
  });

  const samlApp = (name: string, saml: Record<string, unknown> = {}) => ({
    general: { name, type: "SAML", owner: "EHS", businessDomain: "Sustainability", environment: "UAT" },
    // Whatever the portal sends here is replaced by the bridge's managed client.
    oauth: { tokenEndpointAuthMethod: "private_key_jwt", grantTypes: ["authorization_code"], scopes: ["openid"] },
    identityProviders: { providerIds: [idpId], defaultProviderId: idpId },
    saml: {
      metadataXml: spMetadata({ entityId, acs: [{ url: `https://ul360-${suffix}.example.com/saml/acs` }] }),
      nameIdFormat: "emailAddress",
      attributes: [
        { name: "email", claim: "email" },
        { name: "firstName", claim: "given_name" },
      ],
      ...saml,
    },
  });
  const internal = (path: string) =>
    supertest(h.internal).get(`/internal${path}`).set("authorization", `Bearer ${h.env.INTERNAL_SERVICE_TOKEN}`);

  it("registers a SAML application: no secret, the bridge's private_key_jwt client in Hydra, SP settings stored", async () => {
    const res = await admin.post("/api/applications", samlApp(`IT UL360 ${suffix}`));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    created.push(res.body.application.id);
    expect(res.body.clientSecret).toBeNull();

    const hydra = await h.ctx.hydra.getClient(res.body.clientId);
    expect(hydra).toMatchObject({
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_signing_alg: "RS256",
      jwks_uri: h.env.SAML_BRIDGE_JWKS_URI,
      grant_types: ["authorization_code"],
      redirect_uris: [`${h.env.SAML_BRIDGE_PUBLIC_URL}/saml/oidc-callback`],
      skip_consent: true,
    });
    expect(hydra?.scope?.split(" ").sort()).toEqual(["email", "openid", "profile"]);

    const detail = (await admin.get(`/api/applications/${res.body.application.id}`)).body;
    expect(detail.sync.status).toBe("IN_SYNC");
    expect(detail.saml).toMatchObject({
      entityId,
      acsUrl: `https://ul360-${suffix}.example.com/saml/acs`,
      nameIdFormat: "emailAddress",
      requireSignedAuthnRequests: true,
      signResponse: true,
      spSignsAuthnRequests: true,
      spSigningCertificates: 1,
      idp: {
        entityId: `${h.env.SAML_BRIDGE_PUBLIC_URL}/saml/metadata`,
        metadataUrl: `${h.env.SAML_BRIDGE_PUBLIC_URL}/saml/metadata`,
        ssoUrl: `${h.env.SAML_BRIDGE_PUBLIC_URL}/saml/sso`,
      },
    });
    expect(detail.saml.attributes).toEqual([
      { name: "email", claim: "email" },
      { name: "firstName", claim: "given_name" },
    ]);
  });

  it("the internal API lists active SAML applications for the bridge (service token required)", async () => {
    const res = await internal("/v1/saml/service-providers");
    expect(res.status).toBe(200);
    const sp = res.body.serviceProviders.find((s: { entityId: string }) => s.entityId === entityId);
    expect(sp).toMatchObject({
      applicationId: created[0],
      name: `IT UL360 ${suffix}`,
      acsUrl: `https://ul360-${suffix}.example.com/saml/acs`,
    });
    expect(sp.clientId).toMatch(/[0-9a-f-]{36}/);
    expect(sp.metadataXml).toContain(entityId);
    expect((await supertest(h.internal).get("/internal/v1/saml/service-providers").set("authorization", "Bearer nope")).status).toBe(401);
  });

  it("an entityID can be registered once; invalid metadata points at saml.metadataXml", async () => {
    const dup = await admin.post("/api/applications", samlApp(`IT UL360 dup ${suffix}`));
    expect(dup.status).toBe(422);
    expect(dup.body.error.details[0]).toMatchObject({ path: "saml.metadataXml" });
    expect(dup.body.error.details[0].message).toMatch(/already registered/);

    const broken = await admin.post("/api/applications", samlApp(`IT broken ${suffix}`, { metadataXml: "<md:EntityDescriptor" }));
    expect(broken.status).toBe(422);
    expect(broken.body.error.details[0].path).toBe("saml.metadataXml");

    const missing = await admin.post("/api/applications", { ...samlApp(`IT missing ${suffix}`), saml: undefined });
    expect(missing.status).toBe(422);
  });

  it("updates SP settings (history records the change); the client stays managed; the type is fixed", async () => {
    const id = created[0]!;
    const before = (await admin.get(`/api/applications/${id}`)).body;
    const body = {
      ...samlApp(`IT UL360 ${suffix}`, { nameIdFormat: "persistent", attributes: [{ name: "mail", claim: "email" }], signResponse: false }),
      oauth: {
        tokenEndpointAuthMethod: "client_secret_basic",
        grantTypes: ["client_credentials"],
        redirectUris: ["https://evil.example/cb"],
        scopes: ["openid"],
      },
      version: before.version,
    };
    const res = await admin.put(`/api/applications/${id}`, body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.saml).toMatchObject({
      nameIdFormat: "persistent",
      signResponse: false,
      attributes: [{ name: "mail", claim: "email" }],
    });
    expect(res.body.oauth.redirectUris).toEqual([`${h.env.SAML_BRIDGE_PUBLIC_URL}/saml/oidc-callback`]);
    expect(res.body.oauth.tokenEndpointAuthMethod).toBe("private_key_jwt");
    const history = (await admin.get(`/api/applications/${id}/history`)).body;
    expect(history[0].changeSummary).toMatch(/saml/);

    const asWeb = await admin.put(`/api/applications/${id}`, {
      ...body,
      general: { ...body.general, type: "WEB" },
      version: res.body.version,
    });
    expect(asWeb.status).toBe(422);
  });

  it("a disabled SAML application disappears from the bridge's list", async () => {
    const id = created[0]!;
    expect((await admin.post(`/api/applications/${id}/disable`, { reason: "test" })).status).toBe(200);
    const list = (await internal("/v1/saml/service-providers")).body.serviceProviders;
    expect(list.some((s: { entityId: string }) => s.entityId === entityId)).toBe(false);
    expect((await admin.post(`/api/applications/${id}/enable`)).status).toBe(200);
  });
});
