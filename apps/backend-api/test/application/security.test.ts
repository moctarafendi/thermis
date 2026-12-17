// Security use cases with in-memory fakes for Hydra and the database: no stack needed.
// Shows the payoff of the ports: rotation and revocation are tested without touching real keys or tokens.
import { describe, expect, it } from "vitest";
import type {
  AuditTrail,
  ClientOwnerLookup,
  SessionAuthority,
  SigningKeyStore,
  TokenAuthority,
  TokenCacheInvalidation,
} from "../../src/application/security/ports.js";
import { SessionService } from "../../src/application/security/session.service.js";
import { SigningKeyService } from "../../src/application/security/signing-key.service.js";
import { TokenService } from "../../src/application/security/token.service.js";
import type { Actor } from "../../src/context.js";
import type { AuditEntry } from "../../src/domain/audit/audit-entry.js";
import { looksLikeSubjectId } from "../../src/domain/security/security.js";
import type { PublicJwk } from "../../src/hydra/hydra-admin.js";
import { AppError } from "../../src/lib/errors.js";

const jwk = (k: Record<string, string>) => k as unknown as PublicJwk;
const actor: Actor = { type: "ADMIN", id: "a1", email: "admin@thermis.test" };

/** Records the revocation markers sent to the gateway's token cache, in order, after Hydra's calls. */
function recordingTokenCache(log: unknown[] = []) {
  const cache: TokenCacheInvalidation = {
    revokeSubject: async (s) => (log.push(["cache:subject", s]), true),
    revokeClient: async (c) => (log.push(["cache:client", c]), true),
  };
  return { cache, log };
}

function recordingAudit() {
  const entries: AuditEntry[] = [];
  const trail: AuditTrail = { record: async (_a, e) => void entries.push(e), recordFailure: async () => undefined };
  return { trail, entries };
}

describe("SigningKeyService", () => {
  it("rotates a set and audits the new key ids", async () => {
    const created: string[] = [];
    const store: SigningKeyStore = {
      getKeySet: async () => [],
      publicJwks: async () => [],
      discovery: async () =>
        ({ jwks_uri: "https://id.example.com/.well-known/jwks.json" }) as Awaited<ReturnType<SigningKeyStore["discovery"]>>,
      createKey: async (set, alg) => (created.push(`${set}/${alg}`), [jwk({ kid: "k2", kty: "RSA", alg })]),
    };
    const { trail, entries } = recordingAudit();
    const result = await new SigningKeyService(store, trail).rotate("hydra.jwt.access-token", "ES256", actor);
    expect(created).toEqual(["hydra.jwt.access-token/ES256"]);
    expect(result).toEqual({ set: "hydra.jwt.access-token", keys: [{ kid: "k2", kty: "RSA", alg: "ES256" }] });
    expect(entries).toEqual([
      {
        action: "signing_key.rotated",
        targetType: "key_set",
        targetId: "hydra.jwt.access-token",
        targetName: "hydra.jwt.access-token",
        details: { alg: "ES256", kids: ["k2"] },
      },
    ]);
  });

  it("lists both key sets and the published JWKS location", async () => {
    const store: SigningKeyStore = {
      getKeySet: async (set) => [jwk({ kid: `${set}-1` })],
      publicJwks: async () => [jwk({ kid: "pub" })],
      discovery: async () => ({ jwks_uri: "https://id.example.com/jwks" }) as Awaited<ReturnType<SigningKeyStore["discovery"]>>,
      createKey: async () => [],
    };
    expect(await new SigningKeyService(store, recordingAudit().trail).list()).toEqual({
      sets: [
        { set: "hydra.openid.id-token", keys: [{ kid: "hydra.openid.id-token-1" }] },
        { set: "hydra.jwt.access-token", keys: [{ kid: "hydra.jwt.access-token-1" }] },
      ],
      published: [{ kid: "pub" }],
      jwksUri: "https://id.example.com/jwks",
    });
  });
});

describe("TokenService", () => {
  const owners: ClientOwnerLookup = {
    findByClientId: async (id) => (id === "c1" ? { applicationId: "app1", applicationName: "Billing" } : null),
  };

  it("revokes only clients of Thermis applications", async () => {
    const deleted: string[] = [];
    const tokens: TokenAuthority = { introspect: async () => ({ active: false }), deleteClientTokens: async (id) => void deleted.push(id) };
    const { trail, entries } = recordingAudit();
    const svc = new TokenService(tokens, owners, trail);
    await expect(svc.revokeClientTokens("unknown", actor)).rejects.toBeInstanceOf(AppError);
    expect(deleted).toEqual([]);
    await svc.revokeClientTokens("c1", actor);
    expect(deleted).toEqual(["c1"]);
    expect(entries[0]).toMatchObject({ action: "token.revoked", targetId: "app1", targetName: "Billing" });
  });

  it("tells the gateway's token cache after Hydra deleted the client's tokens", async () => {
    const order: unknown[] = [];
    const tokens: TokenAuthority = {
      introspect: async () => ({ active: false }),
      deleteClientTokens: async (id) => void order.push(["hydra", id]),
    };
    const { cache } = recordingTokenCache(order);
    await new TokenService(tokens, owners, recordingAudit().trail, cache).revokeClientTokens("c1", actor);
    expect(order).toEqual([
      ["hydra", "c1"],
      ["cache:client", "c1"],
    ]);
  });

  it("audits the introspection outcome but never the token", async () => {
    const tokens: TokenAuthority = {
      introspect: async () => ({ active: true, client_id: "c1", token_use: "access_token" }),
      deleteClientTokens: async () => undefined,
    };
    const { trail, entries } = recordingAudit();
    await new TokenService(tokens, owners, trail).introspect("secret-token-value", undefined, actor);
    expect(entries[0]).toEqual({
      action: "token.introspected",
      targetType: "token",
      targetId: "c1",
      details: { active: true, clientId: "c1", tokenUse: "access_token" },
    });
    expect(JSON.stringify(entries)).not.toContain("secret-token-value");
  });
});

describe("SessionService", () => {
  it("revokes all consent (and the login session) unless a client is given", async () => {
    const calls: unknown[] = [];
    const authority: SessionAuthority = {
      listConsentSessions: async () => [],
      revokeConsentSessions: async (p) => void calls.push(["consent", p]),
      revokeLoginSessions: async (p) => void calls.push(["login", p]),
    };
    const svc = new SessionService(authority, { findById: async () => null, search: async () => [] }, recordingAudit().trail);
    await svc.revoke("u1", undefined, true, actor);
    await svc.revoke("u2", "c1", false, actor);
    expect(calls).toEqual([
      ["consent", { subject: "u1", all: true }],
      ["login", { subject: "u1" }],
      ["consent", { subject: "u2", client: "c1" }],
    ]);
  });

  it("tells the gateway's token cache about the subject after Hydra revoked the sessions", async () => {
    const calls: unknown[] = [];
    const authority: SessionAuthority = {
      listConsentSessions: async () => [],
      revokeConsentSessions: async () => void calls.push(["hydra:consent"]),
      revokeLoginSessions: async () => void calls.push(["hydra:login"]),
    };
    const { cache } = recordingTokenCache(calls);
    const svc = new SessionService(authority, { findById: async () => null, search: async () => [] }, recordingAudit().trail, cache);
    await svc.revoke("u1", "c1", true, actor);
    expect(calls).toEqual([["hydra:consent"], ["hydra:login"], ["cache:subject", "u1"]]);
  });

  it("only looks up a profile for subjects that look like Thermis ids", () => {
    expect(looksLikeSubjectId("0b6e2d8c-1111-4a4a-9c9c-aaaaaaaaaaaa")).toBe(true);
    expect(looksLikeSubjectId("auth0|12345")).toBe(false);
  });
});
