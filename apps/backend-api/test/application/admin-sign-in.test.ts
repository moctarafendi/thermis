// AdminSignInService with in-memory fakes: covers branches that are awkward to reach through a real
// Hydra (a token without e-mail or sid, an OIDC failure) and pins the order of the side effects.
import { describe, expect, it } from "vitest";
import { AdminSignInService } from "../../src/application/auth/admin-sign-in.service.js";
import type { AdminOidcClient, AdminSessionRepository, LoginTransactionStore } from "../../src/application/auth/ports.js";
import type { LoginTransaction, SignInCandidate } from "../../src/domain/auth/admin-sign-in.js";

const request = { ipAddress: "10.1.1.1", userAgent: "ua".repeat(200), requestId: "r1" };
const callback = new URL("http://portal/api/auth/callback?code=c&state=s1");

function setup(opts: { claims?: Record<string, unknown> & { sub: string }; oidcFails?: boolean; admins?: SignInCandidate[] } = {}) {
  const events: string[] = [];
  const txs = new Map<string, LoginTransaction>([
    ["s1", { id: "s1", codeVerifier: "v", nonce: "n", returnTo: "/apps", expiresAt: new Date(Date.now() + 60_000) }],
  ]);
  const admins = [...(opts.admins ?? [])];
  const sessions: object[] = [];
  const audits: { actor: object; entry: Record<string, unknown> }[] = [];
  const oidc: AdminOidcClient = {
    beginLogin: async () => ({ url: "https://hydra/auth", state: "new", codeVerifier: "cv", nonce: "nn" }),
    completeLogin: async (_url, tx) => {
      events.push(`exchange:${tx.state}`);
      if (opts.oidcFails) throw new Error("bad code");
      return opts.claims ?? { sub: "unknown" };
    },
    endSessionUrl: async () => "https://hydra/logout",
  };
  const store: LoginTransactionStore = {
    purgeExpired: async () => void events.push("purge"),
    save: async (tx) => void txs.set(tx.id, tx),
    find: async (s) => txs.get(s) ?? null,
    delete: async (s) => void (events.push(`delete:${s}`), txs.delete(s)),
  };
  const repo: AdminSessionRepository = {
    findBySubject: async (s) => admins.find((a) => a.subject === s) ?? null,
    findByEmail: async (e) => admins.find((a) => a.email === e) ?? null,
    linkInvitation: async (id, subject) => {
      const a = admins.find((x) => x.id === id)!;
      Object.assign(a, { subject, status: "ACTIVE" });
      return a;
    },
    createSession: async (s) => void sessions.push(s),
    recordLogin: async () => void events.push("lastLogin"),
    revokeSession: async (id) => void events.push(`revoke:${id}`),
    audit: async (actor, entry) => void audits.push({ actor, entry: entry as unknown as Record<string, unknown> }),
  };
  const svc = new AdminSignInService(
    oidc,
    store,
    repo,
    { create: () => ({ token: "tok", hash: "hash-of-tok" }) },
    3600_000,
    { warn: () => events.push("warn") },
    600_000,
  );
  return { svc, events, txs, admins, sessions, audits };
}

describe("AdminSignInService", () => {
  it("starts a login: purges expired transactions and stores the new one with a safe returnTo", async () => {
    const { svc, events, txs } = setup();
    expect(await svc.startLogin("//evil")).toBe("https://hydra/auth");
    expect(events).toEqual(["purge"]);
    expect(txs.get("new")).toMatchObject({ codeVerifier: "cv", nonce: "nn", returnTo: "/" });
    // ADMIN_LOGIN_TRANSACTION_SECONDS (600 s here) decides how long it can be completed.
    const ttl = txs.get("new")!.expiresAt.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(590_000);
    expect(ttl).toBeLessThanOrEqual(600_000);
  });

  it("consumes the transaction before the code exchange and reports a failed exchange as login_failed", async () => {
    const { svc, events, txs } = setup({ oidcFails: true });
    expect(await svc.completeLogin({ state: "s1" }, callback, request)).toEqual({ ok: false, reason: "login_failed" });
    expect(events).toEqual(["delete:s1", "exchange:s1", "warn"]);
    expect(txs.has("s1")).toBe(false);
  });

  it("opens a session for an active administrator: hash stored, user agent trimmed, token returned", async () => {
    const { svc, sessions, audits, events } = setup({
      claims: { sub: "sub-1", sid: "sid-1" },
      admins: [{ id: "a1", email: "a@x", subject: "sub-1", status: "ACTIVE" }],
    });
    expect(await svc.completeLogin({ state: "s1" }, callback, request)).toEqual({ ok: true, returnTo: "/apps", sessionToken: "tok" });
    expect(sessions).toEqual([
      {
        tokenHash: "hash-of-tok",
        administratorId: "a1",
        hydraSid: "sid-1",
        ipAddress: "10.1.1.1",
        userAgent: "ua".repeat(150),
        expiresAt: expect.any(Date),
      },
    ]);
    expect(events).toContain("lastLogin");
    expect(audits).toEqual([
      {
        actor: expect.objectContaining({ id: "a1", email: "a@x", requestId: "r1" }),
        entry: { action: "admin.login", targetType: "administrator", targetId: "a1", targetName: "a@x" },
      },
    ]);
  });

  it("refuses a token without e-mail for an unknown subject and audits the subject", async () => {
    const { svc, sessions, audits } = setup({ claims: { sub: "nobody" } });
    expect(await svc.completeLogin({ state: "s1" }, callback, request)).toEqual({ ok: false, reason: "not_authorized" });
    expect(sessions).toEqual([]);
    expect(audits[0]!.entry).toMatchObject({
      outcome: "FAILURE",
      targetName: null,
      details: { reason: "not an administrator", subject: "nobody" },
    });
    expect(audits[0]!.actor).toMatchObject({ id: null, email: null });
  });

  it("logs out: revokes the session and audits before returning Hydra's end-session URL", async () => {
    const { svc, events, audits } = setup();
    expect(await svc.logout({ sessionId: "sess", adminId: "a1", email: "a@x" }, { ipAddress: null, requestId: "r2" })).toBe(
      "https://hydra/logout",
    );
    expect(events).toEqual(["revoke:sess"]);
    expect(audits[0]!.entry).toMatchObject({ action: "admin.logout", targetId: "a1" });
    expect(await setup().svc.logout(null, { ipAddress: null, requestId: "r3" })).toBe("https://hydra/logout");
  });
});
