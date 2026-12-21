import type { Db } from "../lib/prisma.js";

export interface DetachedLocalProvider {
  name: string;
  clientId: string | null;
  remainingProviders: number;
}

/**
 * Local accounts sign in to the admin portal only. Removes the LOCAL identity provider from every
 * application whose client is not the portal (applications without a client included) and returns
 * the applications it changed. Idempotent: a second run finds nothing and returns [].
 */
export async function detachLocalProvider(db: Db, adminPortalClientId: string): Promise<DetachedLocalProvider[]> {
  const links = await db.applicationIdentityProvider.findMany({
    where: {
      provider: { type: "LOCAL" },
      application: { NOT: { oauthClient: { is: { hydraClientId: adminPortalClientId } } } },
    },
    select: {
      applicationId: true,
      providerId: true,
      application: { select: { name: true, oauthClient: { select: { hydraClientId: true } } } },
    },
    orderBy: { application: { name: "asc" } },
  });
  const detached: DetachedLocalProvider[] = [];
  for (const link of links) {
    await db.applicationIdentityProvider.delete({
      where: { applicationId_providerId: { applicationId: link.applicationId, providerId: link.providerId } },
    });
    detached.push({
      name: link.application.name,
      clientId: link.application.oauthClient?.hydraClientId ?? null,
      remainingProviders: await db.applicationIdentityProvider.count({ where: { applicationId: link.applicationId } }),
    });
  }
  return detached;
}
