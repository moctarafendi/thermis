// Disabling or deleting an application tells the gateway's token cache, after Hydra revoked the tokens.
import { describe, expect, it } from "vitest";
import type { TokenCacheInvalidation } from "../../src/application/common/ports.js";
import { ApplicationCommandService } from "../../src/application/applications/application-command.service.js";
import type { Actor } from "../../src/context.js";

const actor: Actor = { type: "ADMIN", id: "a1", email: "admin@thermis.test" };

function service(order: unknown[], cacheAnswer = true) {
  const app = { id: "app1", name: "Billing", status: "ACTIVE", oauthClient: { hydraClientId: "client-1" } };
  const uow = {
    setStatus: async () => undefined,
    audit: async () => undefined,
    recordHistory: async () => undefined,
    deleteApplication: async () => undefined,
  };
  const repository = { inTransaction: async (fn: (u: typeof uow) => Promise<void>) => fn(uow) };
  const clients = {
    deleteClientTokens: async (id: string) => void order.push(["hydra:tokens", id]),
    revokeConsentSessions: async (p: unknown) => void order.push(["hydra:consent", p]),
    deleteClient: async (id: string) => void order.push(["hydra:delete", id]),
  };
  const queries = { load: async () => app };
  const cache: TokenCacheInvalidation = {
    revokeSubject: async () => true,
    revokeClient: async (id) => (order.push(["cache:client", id]), cacheAnswer),
  };
  const audit = { record: async () => undefined, recordFailure: async () => undefined };
  return new ApplicationCommandService(
    repository as never,
    clients as never,
    audit,
    {} as never,
    queries as never,
    { error: () => undefined },
    null,
    cache,
  );
}

describe("application revocation and the gateway's token cache", () => {
  it("disable: Hydra first, then the cache marker", async () => {
    const order: unknown[] = [];
    const { warnings } = await service(order).disable("app1", "incident", actor);
    expect(order).toEqual([
      ["hydra:tokens", "client-1"],
      ["hydra:consent", { client: "client-1", all: true }],
      ["cache:client", "client-1"],
    ]);
    expect(warnings).toEqual([]);
  });

  it("disable: a marker that could not be written is reported as a warning", async () => {
    const { warnings } = await service([], false).disable("app1", undefined, actor);
    expect(warnings).toEqual(["The gateway's token cache was not told: cached token answers may stay valid until its cache TTL"]);
  });

  it("delete: the client is deleted in Hydra, then the cache marker", async () => {
    const order: unknown[] = [];
    await service(order).delete("app1", actor);
    expect(order).toEqual([
      ["hydra:delete", "client-1"],
      ["cache:client", "client-1"],
    ]);
  });
});
