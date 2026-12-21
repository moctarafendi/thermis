// Portal administrators and built-in local identity accounts (≈ Thermis.Domain/Administrators).
// Plain types and pure rules only.
import type { AdministratorStatus, LocalAccountStatus, RoleKey } from "@thermis/shared";
import { AppError } from "../../lib/errors.js";

export type { AdministratorStatus, LocalAccountStatus };

export interface Administrator {
  id: string;
  email: string;
  displayName: string;
  /** Hydra subject, set on the first sign-in (the invitation is then "linked"). */
  subject: string | null;
  status: AdministratorStatus;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AdministratorWithRoles extends Administrator {
  roles: RoleKey[];
}

/** Who is calling: the self-protection rules depend on it. */
export interface Caller {
  id: string;
  roles: readonly string[];
}

/** An administrator cannot lock themselves out. */
export function assertCanUpdate(caller: Caller, targetId: string, change: { status?: string; roles?: readonly string[] }): void {
  const removesOwnSuperAdmin = !!change.roles && !change.roles.includes("SUPER_ADMIN") && caller.roles.includes("SUPER_ADMIN");
  if (targetId === caller.id && (change.status === "SUSPENDED" || removesOwnSuperAdmin)) {
    throw AppError.conflict("You cannot suspend yourself or remove your own Super Administrator role");
  }
}

export function assertCanDelete(caller: Caller, targetId: string): void {
  if (targetId === caller.id) throw AppError.conflict("You cannot delete yourself");
}

export const administratorExistsError = () => AppError.conflict("An administrator with this e-mail already exists");

// ─────────── built-in local identity accounts ───────────

export interface LocalAccount {
  id: string;
  email: string;
  displayName: string;
  /** scrypt hash; never leaves the server. */
  passwordHash: string;
  status: LocalAccountStatus;
  failedAttempts: number;
  lockedUntil: Date | null;
  /** Set once TOTP enrolment is confirmed. */
  totpEnabledAt: Date | null;
  passwordChangedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** Temporarily locked after too many failed sign-ins (independent of `status`). */
export function isLocked(a: Pick<LocalAccount, "lockedUntil">, now: Date): boolean {
  return !!a.lockedUntil && a.lockedUntil > now;
}

export const localAccountExistsError = () => AppError.conflict("An account with this e-mail already exists");
