// Use cases for the built-in local identity accounts (users of the LOCAL identity provider).
// Governed by the identity-provider permissions, although served under /api/administrators.
import type { LocalAccountDto, localAccountInputSchema } from "@thermis/shared";
import type { z } from "zod";
import type { Actor } from "../../context.js";
import { isLocked, localAccountExistsError, type LocalAccount } from "../../domain/administrators/administrator.js";
import { AppError } from "../../lib/errors.js";
import { onUniqueViolation } from "../common/unique-violation.js";
import type { LocalAccountRepository, PasswordHasher } from "./ports.js";

export type LocalAccountInput = z.output<typeof localAccountInputSchema>;

/** Every column except the password hash, plus whether the account is locked right now. */
export function toLocalAccountRow(a: LocalAccount, now: Date): LocalAccountDto {
  return {
    id: a.id,
    email: a.email,
    displayName: a.displayName,
    status: a.status,
    locked: isLocked(a, now),
    failedAttempts: a.failedAttempts,
    lockedUntil: a.lockedUntil?.toISOString() ?? null,
    mfa: a.totpEnabledAt ? "ACTIVE" : "NOT_ENROLLED",
    passwordChangedAt: a.passwordChangedAt.toISOString(),
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

export class LocalAccountService {
  constructor(
    private readonly repository: LocalAccountRepository,
    private readonly hasher: PasswordHasher,
  ) {}

  async list(): Promise<LocalAccountDto[]> {
    const now = new Date();
    return (await this.repository.list()).map((a) => toLocalAccountRow(a, now));
  }

  async create(input: LocalAccountInput, actor: Actor): Promise<{ id: string; email: string; displayName: string }> {
    const acc = await this.repository
      .create({ email: input.email, displayName: input.displayName, passwordHash: await this.hasher.hash(input.password) })
      .catch(onUniqueViolation(localAccountExistsError));
    await this.repository.audit(actor, {
      action: "local_account.created",
      targetType: "local_account",
      targetId: acc.id,
      targetName: acc.email,
    });
    return { id: acc.id, email: acc.email, displayName: acc.displayName };
  }

  /** Sets a new password and unlocks the account. */
  async resetPassword(id: string, password: string, actor: Actor): Promise<void> {
    const acc = await this.repository.setPassword(id, await this.hasher.hash(password), new Date());
    if (!acc) throw AppError.notFound("Local account");
    await this.repository.audit(actor, {
      action: "local_account.password_reset",
      targetType: "local_account",
      targetId: id,
      targetName: acc.email,
    });
  }

  /** Enables or disables the account; either way the failed-attempt lock is cleared. */
  async setStatus(id: string, status: "ACTIVE" | "DISABLED", actor: Actor): Promise<void> {
    const acc = await this.repository.setStatus(id, status);
    if (!acc) throw AppError.notFound("Local account");
    await this.repository.audit(actor, {
      action: `local_account.${status === "ACTIVE" ? "enabled" : "disabled"}`,
      targetType: "local_account",
      targetId: id,
      targetName: acc.email,
    });
  }
}
