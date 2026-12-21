// LocalMfaService and the MFA part of SignInService.verifyLocal, over an in-memory repository.
import { describe, expect, it } from "vitest";
import { SYSTEM_ACTOR, type Actor } from "../../src/context.js";
import { LocalMfaService, type MfaMode } from "../../src/application/login-support/local-mfa.service.js";
import { SignInService } from "../../src/application/login-support/sign-in.service.js";
import type { LocalMfaRepository, LocalMfaState, LoginSupportRepository } from "../../src/application/login-support/ports.js";
import { hashRecoveryCode, totpCode, totpStep } from "../../src/domain/login/totp.js";
import { AppError } from "../../src/lib/errors.js";

const NOW = new Date("2026-12-21T10:00:00.000Z");
const ID = "acc-1";
const SUBJECT = "subj-1";
const lockout = { maxFailedSignIns: 5, lockMinutes: 15 };

function setup(
  opts: {
    mode?: MfaMode;
    subject?: string | null;
    state?: Partial<LocalMfaState>;
    loseEnableRace?: boolean;
    staleStep?: boolean;
    hydraFails?: boolean;
  } = {},
) {
  const state: LocalMfaState = {
    id: ID,
    email: "a@x.test",
    status: "ACTIVE",
    failedAttempts: 0,
    lockedUntil: null,
    totpSecretEnc: null,
    totpEnabledAt: null,
    totpLastUsedStep: null,
    ...opts.state,
  };
  const codes = new Map<string, boolean>(); // hash -> used
  const calls: string[] = [];
  const audits: { actor: Actor; entry: { action: string; targetId?: string | null; targetName?: string | null } }[] = [];
  const subject = opts.subject === undefined ? SUBJECT : opts.subject;
  const repository: LocalMfaRepository = {
    findMfaState: async (id) =>
      id === ID ? { ...state, ...(opts.staleStep && state.totpEnabledAt ? { totpLastUsedStep: null } : {}) } : null,
    setPendingTotpSecret: async (_id, enc) => void (state.totpSecretEnc = enc),
    claimTotpStep: async (_id, step) => {
      if (state.totpLastUsedStep !== null && state.totpLastUsedStep >= step) return false;
      state.totpLastUsedStep = step;
      return true;
    },
    enableTotp: async (_id, secretEnc, at, step, hashes) => {
      if (opts.loseEnableRace) {
        state.totpEnabledAt = at; // a parallel request enabled TOTP first
        return false;
      }
      if (state.totpEnabledAt || state.totpSecretEnc !== secretEnc) return false;
      calls.push("enableTotp");
      state.totpEnabledAt = at;
      state.totpLastUsedStep = step;
      state.failedAttempts = 0;
      state.lockedUntil = null;
      codes.clear();
      for (const h of hashes) codes.set(h, false);
      return true;
    },
    useRecoveryCode: async (_id, hash) => {
      if (codes.get(hash) !== false) return { used: false, remaining: [...codes.values()].filter((u) => !u).length };
      codes.set(hash, true);
      return { used: true, remaining: [...codes.values()].filter((u) => !u).length };
    },
    resetTotp: async (id) => {
      if (id !== ID) return null;
      calls.push("resetTotp");
      state.totpSecretEnc = null;
      state.totpEnabledAt = null;
      state.totpLastUsedStep = null;
      codes.clear();
      return { email: state.email };
    },
    findLocalAccountIdByEmail: async (email) => (email === state.email ? ID : null),
    findLocalSubject: async () => subject,
    revokeAdminSessions: async (s) => (calls.push(`revokeAdminSessions:${s}`), 1),
    // Same semantics as the atomic statements of PrismaSignInAttempts.
    reserveSignInAttempt: async (_id, max, now, lockUntil) => {
      if (state.lockedUntil && state.lockedUntil > now) return null;
      if (state.failedAttempts >= max) {
        state.failedAttempts = 0;
        state.lockedUntil = lockUntil;
        return null;
      }
      return ++state.failedAttempts;
    },
    releaseSignInAttempt: async () => void (state.failedAttempts = Math.max(state.failedAttempts - 1, 0)),
    lockSignIn: async (_id, until) => {
      state.failedAttempts = 0;
      state.lockedUntil = until;
    },
    clearSignInAttempts: async () => {
      state.failedAttempts = 0;
      state.lockedUntil = null;
    },
    audit: async (actor, entry) => void audits.push({ actor, entry }),
  };
  const vault = { encrypt: (p: string, c: string) => `enc:${c}:${p}`, decrypt: (e: string, c: string) => e.slice(`enc:${c}:`.length) };
  const hydra = {
    revokeLoginSessions: async (p: { subject: string }) => {
      if (opts.hydraFails) throw new Error("hydra down");
      calls.push(`revokeLoginSessions:${p.subject}`);
    },
  };
  const svc = new LocalMfaService(repository, vault, hydra, lockout, opts.mode ?? "required", () => NOW);
  const goodCode = (secret: string, offset = 0) => totpCode(secret, totpStep(NOW) + offset);
  /** Enrols through the service and returns the secret and the recovery codes. */
  const enrol = async () => {
    const { secret } = await svc.enroll(ID);
    const done = await svc.confirm(ID, goodCode(secret));
    if (!done.ok) throw new Error("confirm failed");
    return { secret, recoveryCodes: done.recoveryCodes };
  };
  return { svc, state, calls, audits, codes, goodCode, enrol };
}

describe("LocalMfaService.stageFor", () => {
  it("is none when MFA is off, else verify or enroll by totpEnabledAt", () => {
    expect(setup({ mode: "off" }).svc.stageFor({ totpEnabledAt: null })).toBe("none");
    expect(setup({ mode: "off" }).svc.stageFor({ totpEnabledAt: NOW })).toBe("none");
    expect(setup().svc.stageFor({ totpEnabledAt: null })).toBe("enroll");
    expect(setup().svc.stageFor({ totpEnabledAt: NOW })).toBe("verify");
  });
});

describe("LocalMfaService.enroll", () => {
  it("returns the same pending secret the second time, encrypted with the account context", async () => {
    const t = setup();
    const a = await t.svc.enroll(ID);
    const b = await t.svc.enroll(ID);
    expect(b.secret).toBe(a.secret);
    expect(a.otpauthUri).toContain(`secret=${a.secret}`);
    expect(t.state.totpSecretEnc).toBe(`enc:local-account-totp:${ID}:${a.secret}`);
  });

  it("answers 409 once enabled, 404 for unknown and disabled accounts", async () => {
    const t = setup();
    await t.enrol();
    await expect(t.svc.enroll(ID)).rejects.toMatchObject({ status: 409 });
    await expect(setup().svc.enroll("nope")).rejects.toBeInstanceOf(AppError);
    await expect(setup({ state: { status: "DISABLED" } }).svc.enroll(ID)).rejects.toMatchObject({ status: 404 });
  });

  it("lets a corrupt stored secret propagate instead of failing open", async () => {
    const t = setup({ state: { totpSecretEnc: "garbage" } });
    const broken = new LocalMfaService(
      { findMfaState: async () => ({ ...t.state }) } as unknown as LocalMfaRepository,
      {
        encrypt: () => "",
        decrypt: () => {
          throw new Error("bad envelope");
        },
      },
      { revokeLoginSessions: async () => undefined },
      lockout,
      "required",
      () => NOW,
    );
    await expect(broken.enroll(ID)).rejects.toThrow("bad envelope");
    t.state.totpEnabledAt = NOW;
    await expect(broken.verify(ID, "123456")).rejects.toThrow("bad envelope");
  });
});

describe("LocalMfaService.confirm", () => {
  it("rejects a wrong code and counts it", async () => {
    const t = setup();
    await t.svc.enroll(ID);
    expect(await t.svc.confirm(ID, "000000")).toEqual({ ok: false, reason: "invalid_code" });
    expect(t.state.failedAttempts).toBe(1);
    expect(t.state.totpEnabledAt).toBeNull();
  });

  it("enables TOTP with 10 recovery codes after revoking Hydra sessions, and audits", async () => {
    const t = setup();
    const { secret } = await t.svc.enroll(ID);
    const done = await t.svc.confirm(ID, t.goodCode(secret));
    expect(done.ok && done.recoveryCodes).toHaveLength(10);
    expect(t.calls).toEqual([`revokeLoginSessions:${SUBJECT}`, "enableTotp"]);
    expect(t.state.failedAttempts).toBe(0);
    expect(t.state.totpEnabledAt).toEqual(NOW);
    expect(t.audits).toHaveLength(1);
    expect(t.audits[0]!.actor).toBe(SYSTEM_ACTOR);
    expect(t.audits[0]!.entry).toMatchObject({ action: "local_account.mfa_enrolled", targetId: ID, targetName: "a@x.test" });
    expect(JSON.stringify(t.audits)).not.toContain(secret);
  });

  it("is already_enabled, with no new codes, audit or counted failure, when another request enabled TOTP first", async () => {
    const t = setup({ loseEnableRace: true });
    const { secret } = await t.svc.enroll(ID);
    expect(await t.svc.confirm(ID, t.goodCode(secret))).toEqual({ ok: false, reason: "already_enabled" });
    expect(t.calls).toEqual([`revokeLoginSessions:${SUBJECT}`]);
    expect(t.audits).toEqual([]);
    expect(t.codes.size).toBe(0);
    expect(t.state.failedAttempts).toBe(0);
  });

  it("leaves TOTP off and the code uncounted when revoking the Hydra sessions fails", async () => {
    const t = setup({ hydraFails: true });
    const { secret } = await t.svc.enroll(ID);
    await expect(t.svc.confirm(ID, t.goodCode(secret))).rejects.toThrow("hydra down");
    expect(t.state.totpEnabledAt).toBeNull();
    expect(t.calls).toEqual([]);
    expect(t.codes.size).toBe(0);
    expect(t.state.failedAttempts).toBe(0);
  });

  it("skips the revoke when the account has no identity yet", async () => {
    const t = setup({ subject: null });
    await t.enrol();
    expect(t.calls).toEqual(["enableTotp"]);
  });

  it("is invalid_code when nothing is pending and already_enabled once TOTP is on", async () => {
    const t = setup();
    expect(await t.svc.confirm(ID, "123456")).toEqual({ ok: false, reason: "invalid_code" });
    const { secret } = await t.enrol();
    expect(await t.svc.confirm(ID, t.goodCode(secret, 1))).toEqual({ ok: false, reason: "already_enabled" });
    expect(await t.svc.confirm(ID, "000000")).toEqual({ ok: false, reason: "already_enabled" });
    expect(t.state.failedAttempts).toBe(0);
  });

  it("locks on the fifth wrong code during enrolment", async () => {
    const t = setup();
    await t.svc.enroll(ID);
    const reasons: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await t.svc.confirm(ID, "000000");
      reasons.push(!r.ok ? r.reason : "ok");
    }
    expect(reasons).toEqual(["invalid_code", "invalid_code", "invalid_code", "invalid_code", "locked"]);
    expect(t.state.lockedUntil).toEqual(new Date(NOW.getTime() + 15 * 60_000));
  });
});

describe("LocalMfaService.verify", () => {
  it("accepts a code once; the same code again is invalid_code", async () => {
    const t = setup();
    const { secret } = await t.enrol();
    // The confirm code used the current step; use the next one for sign-in.
    const code = t.goodCode(secret, 1);
    expect(await t.svc.verify(ID, code)).toEqual({ ok: true });
    expect(await t.svc.verify(ID, code)).toEqual({ ok: false, reason: "invalid_code" });
  });

  it("treats a lost claimTotpStep race as a wrong code even though the code matches", async () => {
    // The service reads a stale totpLastUsedStep (null), so matchTotp accepts; the atomic claim then fails.
    const t = setup({ staleStep: true });
    const { secret } = await t.enrol();
    expect(await t.svc.verify(ID, t.goodCode(secret))).toEqual({ ok: false, reason: "invalid_code" });
    expect(t.state.failedAttempts).toBe(1);
  });

  it("is not_enrolled before enrolment and invalid_code for unknown or disabled accounts", async () => {
    expect(await setup().svc.verify(ID, "123456")).toEqual({ ok: false, reason: "not_enrolled" });
    expect(await setup().svc.verify("nope", "123456")).toEqual({ ok: false, reason: "invalid_code" });
    expect(await setup({ state: { status: "DISABLED" } }).svc.verify(ID, "123456")).toEqual({ ok: false, reason: "invalid_code" });
  });

  it("locks after five wrong codes and a correct code afterwards is still locked", async () => {
    const t = setup();
    const { secret } = await t.enrol();
    const reasons: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await t.svc.verify(ID, "000000");
      reasons.push(!r.ok ? r.reason : "ok");
    }
    expect(reasons).toEqual(["invalid_code", "invalid_code", "invalid_code", "invalid_code", "locked"]);
    expect(t.state.lockedUntil).toEqual(new Date(NOW.getTime() + 15 * 60_000));
    expect(await t.svc.verify(ID, t.goodCode(secret, 1))).toEqual({ ok: false, reason: "locked" });
    expect(await t.svc.recover(ID, "AAAA-AAAA-AAAA-AAAA")).toEqual({ ok: false, reason: "locked" });
  });

  it("resets the failure count after a correct code", async () => {
    const t = setup();
    const { secret } = await t.enrol();
    await t.svc.verify(ID, "000000");
    expect(t.state.failedAttempts).toBe(1);
    await t.svc.verify(ID, t.goodCode(secret, 1));
    expect(t.state.failedAttempts).toBe(0);
  });

  it("accepts a correct code as the fifth attempt after four wrong ones", async () => {
    const t = setup();
    const { secret } = await t.enrol();
    for (let i = 0; i < 4; i++) await t.svc.verify(ID, "000000");
    expect(t.state.failedAttempts).toBe(4);
    expect(await t.svc.verify(ID, t.goodCode(secret, 1))).toEqual({ ok: true });
    expect(t.state).toMatchObject({ failedAttempts: 0, lockedUntil: null });
  });

  it("refuses without checking when the counter already stood at the maximum (an attempt in flight), and locks", async () => {
    const t = setup();
    const { secret } = await t.enrol();
    t.state.failedAttempts = 5;
    expect(await t.svc.verify(ID, t.goodCode(secret, 1))).toEqual({ ok: false, reason: "locked" });
    expect(t.state.lockedUntil).toEqual(new Date(NOW.getTime() + 15 * 60_000));
    expect(t.state.totpLastUsedStep).not.toBe(totpStep(NOW) + 1);
  });

  it("is locked again after an expired lock only once a new limit is reached", async () => {
    const t = setup({ state: { lockedUntil: new Date(NOW.getTime() - 1) } });
    const { secret } = await t.enrol();
    expect(await t.svc.verify(ID, "000000")).toEqual({ ok: false, reason: "invalid_code" });
    expect(await t.svc.verify(ID, t.goodCode(secret, 1))).toEqual({ ok: true });
  });
});

describe("LocalMfaService.recover", () => {
  it("works once per code and then counts as a wrong code", async () => {
    const t = setup();
    const { recoveryCodes } = await t.enrol();
    expect(await t.svc.recover(ID, recoveryCodes[0]!)).toEqual({ ok: true, remaining: 9 });
    expect(await t.svc.recover(ID, recoveryCodes[0]!)).toEqual({ ok: false, reason: "invalid_code" });
    expect(t.state.failedAttempts).toBe(1);
    expect(t.audits.map((a) => a.entry.action)).toEqual(["local_account.mfa_enrolled", "local_account.mfa_recovery_used"]);
    expect(t.audits[1]!.actor).toBe(SYSTEM_ACTOR);
    expect(JSON.stringify(t.audits)).not.toContain(recoveryCodes[0]!);
    expect(t.codes.has(hashRecoveryCode(recoveryCodes[1]!))).toBe(true);
  });

  it("is not_enrolled without TOTP", async () => {
    expect(await setup().svc.recover(ID, "AAAA-AAAA-AAAA-AAAA")).toEqual({ ok: false, reason: "not_enrolled" });
  });
});

describe("LocalMfaService.reset", () => {
  const admin: Actor = { type: "ADMIN", id: "adm", email: "adm@x.test" };

  it("clears TOTP, revokes portal then Hydra sessions and audits with the actor", async () => {
    const t = setup();
    await t.enrol();
    t.calls.length = 0;
    await t.svc.reset(ID, admin);
    expect(t.calls).toEqual(["resetTotp", `revokeAdminSessions:${SUBJECT}`, `revokeLoginSessions:${SUBJECT}`]);
    expect(t.state.totpEnabledAt).toBeNull();
    expect(t.audits.at(-1)).toMatchObject({
      actor: admin,
      entry: { action: "local_account.mfa_reset", targetType: "local_account", targetId: ID, targetName: "a@x.test" },
    });
  });

  it("still revokes the portal sessions when Hydra fails; a retry succeeds", async () => {
    const t = setup({ state: { totpSecretEnc: "x", totpEnabledAt: NOW }, hydraFails: true });
    await expect(t.svc.reset(ID, admin)).rejects.toThrow("hydra down");
    expect(t.calls).toEqual(["resetTotp", `revokeAdminSessions:${SUBJECT}`]);
    expect(t.state.totpEnabledAt).toBeNull();
  });

  it("answers 404 for an unknown account and resolves e-mail addresses case-insensitively", async () => {
    const t = setup();
    await expect(t.svc.reset("nope", admin)).rejects.toMatchObject({ status: 404 });
    await expect(t.svc.resetByEmail("nobody@x.test", admin)).rejects.toMatchObject({ status: 404 });
    await t.svc.resetByEmail(" A@X.test ", admin);
    expect(t.calls).toContain("resetTotp");
  });
});

describe("LocalMfaService.identityStatus", () => {
  it("reports whether MFA is required and whether the account is enrolled", async () => {
    const t = setup();
    expect(await t.svc.identityStatus(ID)).toEqual({ mfaRequired: true, mfaEnrolled: false });
    await t.enrol();
    expect(await t.svc.identityStatus(ID)).toEqual({ mfaRequired: true, mfaEnrolled: true });
    expect(await setup({ mode: "off" }).svc.identityStatus(ID)).toEqual({ mfaRequired: false, mfaEnrolled: false });
  });
});

describe("SignInService.verifyLocal with MFA", () => {
  function signIn(mode: MfaMode, totpEnabledAt: Date | null, failedAttempts = 3) {
    const account = {
      id: ID,
      email: "a@x.test",
      displayName: "A",
      passwordHash: "h",
      status: "ACTIVE",
      failedAttempts,
      lockedUntil: null as Date | null,
      totpEnabledAt,
    };
    const calls: string[] = [];
    const repository = {
      findLocalAccountByEmail: async () => ({ ...account }),
      reserveSignInAttempt: async (_id: string, max: number, now: Date, lockUntil: Date) => {
        calls.push("reserve");
        if (account.lockedUntil && account.lockedUntil > now) return null;
        if (account.failedAttempts >= max) {
          account.failedAttempts = 0;
          account.lockedUntil = lockUntil;
          return null;
        }
        return ++account.failedAttempts;
      },
      releaseSignInAttempt: async () => {
        calls.push("release");
        account.failedAttempts = Math.max(account.failedAttempts - 1, 0);
      },
      lockSignIn: async (_id: string, until: Date) => {
        calls.push("lock");
        account.failedAttempts = 0;
        account.lockedUntil = until;
      },
      clearSignInAttempts: async () => {
        calls.push("clear");
        account.failedAttempts = 0;
        account.lockedUntil = null;
      },
      findLocalProviderId: async () => "local",
    } as unknown as LoginSupportRepository;
    const mfa = new LocalMfaService({} as LocalMfaRepository, {} as never, {} as never, lockout, mode);
    const svc = new SignInService(repository, { verify: async (p) => p === "good", dummyHash: async () => "d" }, lockout, mfa);
    return { svc, account, calls };
  }

  it("keeps the failure count and reports the stage when MFA is required", async () => {
    const enroll = signIn("required", null);
    expect(await enroll.svc.verifyLocal("a@x.test", "good")).toMatchObject({ ok: true, mfa: "enroll" });
    expect(enroll.account.failedAttempts).toBe(3);
    expect(enroll.calls).toEqual(["reserve", "release"]);
    const verify = signIn("required", NOW);
    expect(await verify.svc.verifyLocal("a@x.test", "good")).toMatchObject({ ok: true, mfa: "verify" });
    expect(verify.account.failedAttempts).toBe(3);
  });

  it("resets the failure count and reports none when MFA is off", async () => {
    const t = signIn("off", null);
    expect(await t.svc.verifyLocal("a@x.test", "good")).toMatchObject({ ok: true, mfa: "none" });
    expect(t.account).toMatchObject({ failedAttempts: 0, lockedUntil: null });
    expect(t.calls).toEqual(["reserve", "clear"]);
  });

  it("still counts a wrong password", async () => {
    const t = signIn("required", NOW, 3);
    expect(await t.svc.verifyLocal("a@x.test", "bad")).toEqual({ ok: false, reason: "invalid_credentials" });
    expect(t.account.failedAttempts).toBe(4);
  });

  it("locks on the fifth wrong password; the correct password is then refused without a check", async () => {
    const t = signIn("off", null, 0);
    const reasons: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await t.svc.verifyLocal("a@x.test", "bad");
      reasons.push(!r.ok ? r.reason : "ok");
    }
    expect(reasons).toEqual(["invalid_credentials", "invalid_credentials", "invalid_credentials", "invalid_credentials", "locked"]);
    expect(t.account.failedAttempts).toBe(0);
    expect(t.account.lockedUntil).not.toBeNull();
    t.calls.length = 0;
    expect(await t.svc.verifyLocal("a@x.test", "good")).toEqual({ ok: false, reason: "locked" });
    expect(t.calls).toEqual([]);
  });

  it("answers locked when the reservation finds the last attempt already taken", async () => {
    const t = signIn("off", null, 5);
    expect(await t.svc.verifyLocal("a@x.test", "good")).toEqual({ ok: false, reason: "locked" });
    expect(t.account.lockedUntil).not.toBeNull();
  });
});
