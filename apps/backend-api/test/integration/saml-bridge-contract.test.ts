// Contract between the API and the SAML bridge: a SAML application registered through the API must be
// read by the bridge's own registry code (tools/saml-bridge/src/sp-registry.mjs) exactly as configured.
// Runs the real internal listener; catches a change on either side that the other does not follow.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSpRegistry, internalApiSource } from "@thermis/saml-bridge/src/sp-registry.mjs";
import { createHarness, integrationEnabled } from "./harness.js";
import { spMetadata } from "../fixtures/saml-metadata.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

describe.skipIf(!integrationEnabled)("SAML bridge reads what the API registered (contract)", () => {
  let h: Harness;
  let admin: Awaited<ReturnType<Harness["sessionFor"]>>;
  let internal: Server;
  let baseUrl: string;
  let appId = "";
  const suffix = Date.now().toString(36);
  const entityId = `https://contract-${suffix}.example.com/saml`;
  const acsUrl = `https://contract-${suffix}.example.com/saml/acs`;

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test");
    internal = h.internal.listen(0, "127.0.0.1");
    await new Promise((r) => internal.once("listening", r));
    baseUrl = `http://127.0.0.1:${(internal.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (appId) await admin.del(`/api/applications/${appId}`);
    internal?.close();
    await h?.close();
  });

  it("every setting arrives in the bridge's service provider; disabling removes it", async () => {
    const local = await h.ctx.db.identityProvider.findUniqueOrThrow({ where: { slug: "local" } });
    const res = await admin.post("/api/applications", {
      general: { name: `IT contract ${suffix}`, type: "SAML", owner: "QA", businessDomain: "Contract", environment: "UAT" },
      oauth: { tokenEndpointAuthMethod: "private_key_jwt", grantTypes: ["authorization_code"], scopes: ["openid"] },
      identityProviders: { providerIds: [local.id] },
      saml: {
        metadataXml: spMetadata({
          entityId,
          acs: [
            { url: `https://contract-${suffix}.example.com/other`, index: 2 },
            { url: acsUrl, index: 1 },
          ],
        }),
        nameIdFormat: "persistent",
        attributes: [
          { name: "mail", claim: "email" },
          { name: "roles", claim: "roles" },
        ],
        requireSignedAuthnRequests: true,
        signResponse: false,
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    appId = res.body.application.id;

    const fetchList = internalApiSource({ baseUrl, serviceToken: h.env.INTERNAL_SERVICE_TOKEN });
    const registry = createSpRegistry({ fetchList, missRefreshMs: 0 });
    const sp = await registry.get(entityId);
    expect(sp).not.toBeNull();
    expect(sp).toMatchObject({
      applicationId: appId,
      name: `IT contract ${suffix}`,
      clientId: res.body.clientId,
      entityId,
      acs: acsUrl, // lowest index chosen by the API, accepted by the bridge
      nameIdFormat: "persistent",
      attributes: [
        { name: "mail", claim: "email" },
        { name: "roles", claim: "roles" },
      ],
      requireSignedAuthnRequests: true,
    });
    expect(sp!.acsUrls.sort()).toEqual([acsUrl, `https://contract-${suffix}.example.com/other`].sort());

    expect((await admin.post(`/api/applications/${appId}/disable`, { reason: "contract test" })).status).toBe(200);
    const fresh = createSpRegistry({ fetchList, missRefreshMs: 0 });
    expect(await fresh.get(entityId)).toBeNull();
  });
});
