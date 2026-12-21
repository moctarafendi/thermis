// Portal administrators and the built-in local identity accounts (both under /api/administrators).
// Characterization tests: written against the code before the layered refactor, so the refactor
// must keep every status code, message, response shape, side effect and audit entry.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROLE_DEFINITIONS } from "@thermis/shared";
import { verifyPassword } from "../../src/security/password.js";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<Harness["sessionFor"]>>;

const suffix = Date.now().toString(36);
const email = (n: string) => `it-adm-${n}-${suffix}@thermis.test`;
const PASSWORD = "Correct-Horse-Battery-9";

describe.skipIf(!integrationEnabled)("administrators and local accounts", () => {
  let h: Harness;
  let su: Session;
  let identityAdmin: Session;
  let auditor: Session;

  beforeAll(async () => {
    h = await createHarness();
    su = await h.sessionFor("SUPER_ADMIN", email("self"));
    identityAdmin = await h.sessionFor("IDENTITY_ADMIN", "it-identity-admin@thermis.test");
    auditor = await h.sessionFor("AUDITOR", "it-auditor@thermis.test");
  });

  afterAll(async () => {
    await h?.ctx.db.administrator.deleteMany({ where: { email: { startsWith: "it-adm-", endsWith: `-${suffix}@thermis.test` } } });
    await h?.ctx.db.localAccount.deleteMany({ where: { email: { endsWith: `-${suffix}@thermis.test` } } });
    await h?.close();
  });

  const lastAudit = (targetId: string, action: string) =>
    h.ctx.db.auditLog.findFirstOrThrow({ where: { targetId, action }, orderBy: { createdAt: "desc" } });

  let invited: { id: string };

  it("lists the role catalog", async () => {
    const res = await auditor.get("/api/administrators/roles");
    expect(res.status).toBe(200);
    expect(res.body).toEqual(Object.entries(ROLE_DEFINITIONS).map(([key, d]) => ({ key, ...d })));
  });

  it("invites an administrator (raw row), assigns roles and rejects duplicates", async () => {
    const res = await su.post("/api/administrators", {
      email: email("Invitee").toUpperCase(),
      displayName: "Invitee",
      roles: ["APPLICATION_ADMIN", "AUDITOR"],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    invited = res.body;
    expect(res.body).toMatchObject({
      email: email("invitee"),
      displayName: "Invitee",
      status: "INVITED",
      subject: null,
      lastLoginAt: null,
    });
    expect(Object.keys(res.body).sort()).toEqual([
      "createdAt",
      "displayName",
      "email",
      "id",
      "lastLoginAt",
      "status",
      "subject",
      "updatedAt",
    ]);
    const roles = await h.ctx.db.administratorRole.findMany({ where: { administratorId: invited.id }, include: { role: true } });
    expect(roles.map((r) => r.role.key).sort()).toEqual(["APPLICATION_ADMIN", "AUDITOR"]);
    const entry = await lastAudit(invited.id, "administrator.invited");
    expect(entry).toMatchObject({
      targetType: "administrator",
      targetName: email("invitee"),
      details: { roles: ["APPLICATION_ADMIN", "AUDITOR"] },
    });

    const dup = await su.post("/api/administrators", { email: email("invitee"), displayName: "Again", roles: ["AUDITOR"] });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe("An administrator with this e-mail already exists");
    expect((await su.post("/api/administrators", { email: email("x"), displayName: "No roles", roles: [] })).status).toBe(422);
  });

  it("lists administrators sorted by e-mail", async () => {
    const res = await auditor.get("/api/administrators");
    expect(res.status).toBe(200);
    const mine = res.body.find((a: { id: string }) => a.id === invited.id);
    expect(mine).toEqual({
      id: invited.id,
      email: email("invitee"),
      displayName: "Invitee",
      status: "INVITED",
      roles: expect.arrayContaining(["APPLICATION_ADMIN", "AUDITOR"]),
      linked: false,
      lastLoginAt: null,
      createdAt: expect.any(String),
    });
    expect(mine.roles).toHaveLength(2);
    const self = res.body.find((a: { id: string }) => a.id === su.admin.id);
    expect(self).toMatchObject({ linked: true, status: "ACTIVE", roles: ["SUPER_ADMIN"] });
    const emails = res.body.map((a: { email: string }) => a.email);
    expect(emails).toEqual([...emails].sort((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it("updates name and roles, audits from/to", async () => {
    const res = await su.put(`/api/administrators/${invited.id}`, { displayName: "Invitee Renamed", roles: ["IDENTITY_ADMIN"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ ok: true });
    const a = await h.ctx.db.administrator.findUniqueOrThrow({
      where: { id: invited.id },
      include: { roles: { include: { role: true } } },
    });
    expect(a.displayName).toBe("Invitee Renamed");
    expect(a.status).toBe("INVITED");
    expect(a.roles.map((r) => r.role.key)).toEqual(["IDENTITY_ADMIN"]);
    const entry = await lastAudit(invited.id, "administrator.updated");
    expect(entry.targetName).toBe(email("invitee"));
    const details = entry.details as { roles: { from: string[]; to?: string[] }; status: { from: string; to?: string } };
    expect(details.roles.from.sort()).toEqual(["APPLICATION_ADMIN", "AUDITOR"]);
    expect(details.roles.to).toEqual(["IDENTITY_ADMIN"]);
    expect(details.status).toEqual({ from: "INVITED" }); // `to` omitted when the status is not changed

    // no roles in the body: roles stay as they are
    expect((await su.put(`/api/administrators/${invited.id}`, { displayName: "Invitee" })).status).toBe(200);
    expect(await h.ctx.db.administratorRole.count({ where: { administratorId: invited.id } })).toBe(1);
  });

  it("suspending revokes the administrator's open sessions", async () => {
    const open = await h.ctx.db.adminSession.create({
      data: { tokenHash: `it-${suffix}-open`, administratorId: invited.id, expiresAt: new Date(Date.now() + 3600_000) },
    });
    const revokedEarlier = new Date(Date.now() - 60_000);
    const old = await h.ctx.db.adminSession.create({
      data: {
        tokenHash: `it-${suffix}-old`,
        administratorId: invited.id,
        expiresAt: new Date(Date.now() + 3600_000),
        revokedAt: revokedEarlier,
      },
    });
    const res = await su.put(`/api/administrators/${invited.id}`, { status: "SUSPENDED" });
    expect(res.status).toBe(200);
    expect((await h.ctx.db.administrator.findUniqueOrThrow({ where: { id: invited.id } })).status).toBe("SUSPENDED");
    expect((await h.ctx.db.adminSession.findUniqueOrThrow({ where: { id: open.id } })).revokedAt).not.toBeNull();
    expect((await h.ctx.db.adminSession.findUniqueOrThrow({ where: { id: old.id } })).revokedAt).toEqual(revokedEarlier);
    expect(((await lastAudit(invited.id, "administrator.updated")).details as { status: unknown }).status).toEqual({
      from: "INVITED",
      to: "SUSPENDED",
    });

    const reactivate = await su.put(`/api/administrators/${invited.id}`, { status: "ACTIVE" });
    expect(reactivate.status).toBe(200);
    expect((await h.ctx.db.adminSession.findUniqueOrThrow({ where: { id: open.id } })).revokedAt).not.toBeNull();
  });

  it("protects the caller's own account, before checking existence", async () => {
    const suspendSelf = await su.put(`/api/administrators/${su.admin.id}`, { status: "SUSPENDED" });
    expect(suspendSelf.status).toBe(409);
    expect(suspendSelf.body.error.message).toBe("You cannot suspend yourself or remove your own Super Administrator role");
    const demoteSelf = await su.put(`/api/administrators/${su.admin.id}`, { roles: ["AUDITOR"] });
    expect(demoteSelf.status).toBe(409);
    expect((await su.put(`/api/administrators/${su.admin.id}`, { roles: ["SUPER_ADMIN", "AUDITOR"] })).status).toBe(200);
    expect((await su.put(`/api/administrators/${su.admin.id}`, { displayName: "Myself" })).status).toBe(200);

    const deleteSelf = await su.del(`/api/administrators/${su.admin.id}`);
    expect(deleteSelf.status).toBe(409);
    expect(deleteSelf.body.error.message).toBe("You cannot delete yourself");

    const missing = await su.put(`/api/administrators/00000000-0000-4000-8000-000000000000`, { displayName: "Ghost" });
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe("Administrator not found");
    expect((await su.del(`/api/administrators/00000000-0000-4000-8000-000000000000`)).status).toBe(404);
  });

  it("deletes an administrator with its roles", async () => {
    const res = await su.del(`/api/administrators/${invited.id}`);
    expect(res.status).toBe(204);
    expect(await h.ctx.db.administrator.count({ where: { id: invited.id } })).toBe(0);
    expect(await h.ctx.db.administratorRole.count({ where: { administratorId: invited.id } })).toBe(0);
    expect((await lastAudit(invited.id, "administrator.deleted")).targetName).toBe(email("invitee"));
  });

  let account: { id: string };

  it("creates a local account with a hashed password and rejects duplicates and weak passwords", async () => {
    const res = await identityAdmin.post("/api/administrators/local-accounts", {
      email: email("Local").toUpperCase(),
      displayName: "Local User",
      password: PASSWORD,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    account = res.body;
    expect(res.body).toEqual({ id: expect.any(String), email: email("local"), displayName: "Local User" });
    const row = await h.ctx.db.localAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(row.passwordHash).toMatch(/^scrypt\$/);
    expect(await verifyPassword(PASSWORD, row.passwordHash)).toBe(true);
    expect((await lastAudit(account.id, "local_account.created")).targetName).toBe(email("local"));

    const dup = await identityAdmin.post("/api/administrators/local-accounts", {
      email: email("local"),
      displayName: "Again",
      password: PASSWORD,
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe("An account with this e-mail already exists");
    const weak = await identityAdmin.post("/api/administrators/local-accounts", {
      email: email("weak"),
      displayName: "Weak",
      password: "short",
    });
    expect(weak.status).toBe(422);
  });

  it("lists local accounts without the hash, with a computed lock flag", async () => {
    await h.ctx.db.localAccount.update({
      where: { id: account.id },
      data: { failedAttempts: 5, lockedUntil: new Date(Date.now() + 600_000) },
    });
    const res = await auditor.get("/api/administrators/local-accounts");
    expect(res.status).toBe(200);
    const mine = res.body.find((a: { id: string }) => a.id === account.id);
    expect(Object.keys(mine).sort()).toEqual([
      "createdAt",
      "displayName",
      "email",
      "failedAttempts",
      "id",
      "locked",
      "lockedUntil",
      "mfa",
      "passwordChangedAt",
      "status",
      "updatedAt",
    ]);
    expect(mine).toMatchObject({ locked: true, failedAttempts: 5, status: "ACTIVE", mfa: "NOT_ENROLLED" });
    expect(JSON.stringify(res.body)).not.toContain("scrypt$");
    await h.ctx.db.localAccount.update({ where: { id: account.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    const later = await auditor.get("/api/administrators/local-accounts");
    expect(later.body.find((a: { id: string }) => a.id === account.id).locked).toBe(false);
    const emails = later.body.map((a: { email: string }) => a.email);
    expect(emails).toEqual([...emails].sort((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it("resets the password and unlocks the account", async () => {
    const before = await h.ctx.db.localAccount.findUniqueOrThrow({ where: { id: account.id } });
    const res = await identityAdmin.post(`/api/administrators/local-accounts/${account.id}/reset-password`, {
      password: "Another-Strong-Pass-42",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ ok: true });
    const after = await h.ctx.db.localAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(await verifyPassword("Another-Strong-Pass-42", after.passwordHash)).toBe(true);
    expect(after).toMatchObject({ failedAttempts: 0, lockedUntil: null });
    expect(after.passwordChangedAt.getTime()).toBeGreaterThan(before.passwordChangedAt.getTime());
    expect((await lastAudit(account.id, "local_account.password_reset")).targetName).toBe(email("local"));

    const missing = await identityAdmin.post(`/api/administrators/local-accounts/00000000-0000-4000-8000-000000000000/reset-password`, {
      password: "Another-Strong-Pass-42",
    });
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe("Local account not found");
    expect((await identityAdmin.post(`/api/administrators/local-accounts/${account.id}/reset-password`, { password: "weak" })).status).toBe(
      422,
    );
  });

  it("shows the MFA state and resets it (403 without identity-providers:write, 404 for unknown ids)", async () => {
    const url = `/api/administrators/local-accounts/${account.id}/reset-mfa`;
    await h.ctx.db.localAccount.update({
      where: { id: account.id },
      data: { totpSecretEnc: "x", totpEnabledAt: new Date(), totpLastUsedStep: 7 },
    });
    const listed = async () =>
      (await auditor.get("/api/administrators/local-accounts")).body.find((a: { id: string }) => a.id === account.id);
    expect((await listed()).mfa).toBe("ACTIVE");

    expect((await auditor.post(url, {})).status).toBe(403);
    expect((await listed()).mfa).toBe("ACTIVE");

    const res = await su.post(url, {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ ok: true });
    const after = await h.ctx.db.localAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(after).toMatchObject({ totpSecretEnc: null, totpEnabledAt: null, totpLastUsedStep: null });
    expect((await listed()).mfa).toBe("NOT_ENROLLED");
    expect((await lastAudit(account.id, "local_account.mfa_reset")).targetName).toBe(email("local"));

    const missing = await su.post(`/api/administrators/local-accounts/00000000-0000-4000-8000-000000000000/reset-mfa`, {});
    expect(missing.status).toBe(404);
  });

  it("disables and enables a local account", async () => {
    await h.ctx.db.localAccount.update({
      where: { id: account.id },
      data: { failedAttempts: 3, lockedUntil: new Date(Date.now() + 600_000) },
    });
    const off = await identityAdmin.post(`/api/administrators/local-accounts/${account.id}/status`, { status: "DISABLED" });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ ok: true });
    expect(await h.ctx.db.localAccount.findUniqueOrThrow({ where: { id: account.id } })).toMatchObject({
      status: "DISABLED",
      failedAttempts: 0,
      lockedUntil: null,
    });
    expect(await h.ctx.db.auditLog.count({ where: { targetId: account.id, action: "local_account.disabled" } })).toBe(1);

    const on = await identityAdmin.post(`/api/administrators/local-accounts/${account.id}/status`, { status: "ACTIVE" });
    expect(on.status).toBe(200);
    expect((await h.ctx.db.localAccount.findUniqueOrThrow({ where: { id: account.id } })).status).toBe("ACTIVE");
    expect((await lastAudit(account.id, "local_account.enabled")).targetName).toBe(email("local"));

    expect((await identityAdmin.post(`/api/administrators/local-accounts/${account.id}/status`, { status: "LOCKED" })).status).toBe(422);
    const missing = await identityAdmin.post(`/api/administrators/local-accounts/00000000-0000-4000-8000-000000000000/status`, {
      status: "ACTIVE",
    });
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe("Local account not found");
  });

  it("enforces permissions", async () => {
    // administrators:manage only for SUPER_ADMIN
    expect(
      (await identityAdmin.post("/api/administrators", { email: email("nope"), displayName: "Nope", roles: ["AUDITOR"] })).status,
    ).toBe(403);
    expect((await identityAdmin.put(`/api/administrators/${su.admin.id}`, { displayName: "Nope" })).status).toBe(403);
    expect((await identityAdmin.del(`/api/administrators/${su.admin.id}`)).status).toBe(403);
    // local accounts follow the identity-provider permissions
    expect(
      (await auditor.post("/api/administrators/local-accounts", { email: email("nope"), displayName: "Nope", password: PASSWORD })).status,
    ).toBe(403);
    expect((await auditor.post(`/api/administrators/local-accounts/${account.id}/status`, { status: "DISABLED" })).status).toBe(403);
    expect((await auditor.post(`/api/administrators/local-accounts/${account.id}/reset-password`, { password: PASSWORD })).status).toBe(
      403,
    );
  });
});
