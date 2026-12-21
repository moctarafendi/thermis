// The read models the portal consumes are typed by the DTOs in @thermis/shared. These tests pin the
// runtime shape to those DTOs: dates leave the API as ISO strings and internal columns stay inside.
import { describe, expect, it } from "vitest";
import type { AdministratorDto, ConfigHistoryDto, IdentityDto, LocalAccountDto } from "@thermis/shared";
import { toAdministratorRow } from "../../src/application/administrators/administrator.service.js";
import { toLocalAccountRow } from "../../src/application/administrators/local-account.service.js";
import type { IdentityProviderRepository } from "../../src/application/identity-providers/ports.js";
import { IdentityProviderQueryService } from "../../src/application/identity-providers/identity-provider-query.service.js";
import { toIdentityRow } from "../../src/application/security/session.service.js";

const created = new Date("2026-01-02T03:04:05.000Z");
const later = new Date("2026-02-03T04:05:06.000Z");

describe("API read models", () => {
  it("maps an administrator to AdministratorDto with ISO dates", () => {
    const row = toAdministratorRow({
      id: "a1",
      email: "admin@thermis.test",
      displayName: "Admin",
      subject: "s1",
      status: "ACTIVE",
      roles: ["SUPER_ADMIN"],
      lastLoginAt: later,
      createdAt: created,
      updatedAt: later,
    });
    expect(row).toEqual<AdministratorDto>({
      id: "a1",
      email: "admin@thermis.test",
      displayName: "Admin",
      status: "ACTIVE",
      roles: ["SUPER_ADMIN"],
      linked: true,
      lastLoginAt: later.toISOString(),
      createdAt: created.toISOString(),
    });
  });

  it("maps a local account to LocalAccountDto without the password hash", () => {
    const row = toLocalAccountRow(
      {
        id: "l1",
        email: "user@thermis.test",
        displayName: "User",
        passwordHash: "scrypt$secret",
        status: "ACTIVE",
        failedAttempts: 5,
        lockedUntil: later,
        totpEnabledAt: later,
        passwordChangedAt: created,
        createdAt: created,
        updatedAt: later,
      },
      created,
    );
    expect(row).toEqual<LocalAccountDto>({
      id: "l1",
      email: "user@thermis.test",
      displayName: "User",
      status: "ACTIVE",
      locked: true,
      failedAttempts: 5,
      lockedUntil: later.toISOString(),
      mfa: "ACTIVE",
      passwordChangedAt: created.toISOString(),
      createdAt: created.toISOString(),
      updatedAt: later.toISOString(),
    });
  });

  it("maps a federated identity to IdentityDto with an ISO last sign-in", () => {
    const row = toIdentityRow({
      id: "s1",
      email: null,
      displayName: "User",
      lastLoginAt: later,
      provider: { name: "Entra", type: "ENTRA_ID" },
    });
    expect(row).toEqual<IdentityDto>({
      subject: "s1",
      email: null,
      displayName: "User",
      provider: "Entra",
      providerType: "ENTRA_ID",
      lastLoginAt: later.toISOString(),
    });
  });

  it("lists identity provider history as ConfigHistoryDto, without internal columns", async () => {
    const repository = {
      findById: async () => ({ id: "p1" }),
      findHistory: async () => [
        {
          id: "h1",
          entityType: "IDENTITY_PROVIDER",
          entityId: "p1",
          version: 2,
          snapshot: { name: "X" },
          changeSummary: "Updated",
          changedById: "a1",
          changedByEmail: "admin@thermis.test",
          createdAt: created,
        },
      ],
    } as unknown as IdentityProviderRepository;
    const history = await new IdentityProviderQueryService(repository, { authAppPublicUrl: "https://auth.example.com" }).history("p1");
    expect(history).toEqual<ConfigHistoryDto[]>([
      {
        id: "h1",
        version: 2,
        changeSummary: "Updated",
        changedByEmail: "admin@thermis.test",
        createdAt: created.toISOString(),
        snapshot: { name: "X" },
      },
    ]);
  });
});
