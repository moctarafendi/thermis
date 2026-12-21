// Seed clean-up: the LOCAL provider belongs to the admin portal only, so it is detached from every other application.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detachLocalProvider } from "../../src/scripts/detach-local-provider.js";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const suffix = Date.now().toString(36);

describe.skipIf(!integrationEnabled)("detachLocalProvider", () => {
  let h: Harness;
  const nameA = `it-detach-a-${suffix}`;
  const nameB = `it-detach-b-${suffix}`;
  const nameC = `it-detach-c-${suffix}`;
  const clientA = `it-detach-a-client-${suffix}`;
  const clientB = `it-detach-b-client-${suffix}`;
  const slug = `it-detach-oidc-${suffix}`;
  let portalClientId: string;

  beforeAll(async () => {
    h = await createHarness();
    const db = h.ctx.db;
    portalClientId = h.ctx.env.ADMIN_PORTAL_CLIENT_ID;
    const local = await db.identityProvider.findFirstOrThrow({ where: { type: "LOCAL" } });
    const other = await db.identityProvider.create({ data: { name: slug, slug, type: "GENERIC_OIDC" } });
    // Application without any client: the null relation must not slip through the filter.
    await db.application.create({
      data: {
        name: nameC,
        type: "WEB",
        owner: "it",
        businessDomain: "it",
        environment: "DEVELOPMENT",
        identityProviders: { create: [{ providerId: local.id, isDefault: true }] },
      },
    });
    for (const [name, clientId, providerIds] of [
      [nameA, clientA, [local.id, other.id]],
      [nameB, clientB, [local.id]],
    ] as const) {
      await db.application.create({
        data: {
          name,
          type: "WEB",
          owner: "it",
          businessDomain: "it",
          environment: "DEVELOPMENT",
          oauthClient: {
            create: {
              hydraClientId: clientId,
              clientType: "CONFIDENTIAL",
              tokenEndpointAuthMethod: "client_secret_basic",
              grantTypes: [],
              responseTypes: [],
            },
          },
          identityProviders: { create: providerIds.map((providerId, i) => ({ providerId, isDefault: i === 0 })) },
        },
      });
    }
  });

  afterAll(async () => {
    await h?.ctx.db.application.deleteMany({ where: { name: { in: [nameA, nameB, nameC] } } });
    await h?.ctx.db.identityProvider.deleteMany({ where: { slug } });
    await h?.close();
  });

  it("detaches LOCAL from non-portal applications, keeps the portal's, and is idempotent", async () => {
    const db = h.ctx.db;
    const result = await detachLocalProvider(db, portalClientId);
    expect(result).toEqual(
      expect.arrayContaining([
        { name: nameA, clientId: clientA, remainingProviders: 1 },
        { name: nameB, clientId: clientB, remainingProviders: 0 },
        { name: nameC, clientId: null, remainingProviders: 0 },
      ]),
    );
    const portalLocal = await db.applicationIdentityProvider.count({
      where: { provider: { type: "LOCAL" }, application: { oauthClient: { hydraClientId: portalClientId } } },
    });
    expect(portalLocal).toBe(1);
    expect(await detachLocalProvider(db, portalClientId)).toEqual([]);
  });
});
