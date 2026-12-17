// Use cases for portal administrators: invite, change roles/status, remove.
// An invited administrator is linked on the first sign-in with a verified e-mail (see auth).
import {
  ROLE_DEFINITIONS,
  type AdministratorDto,
  type RoleDto,
  type RoleKey,
  type administratorInputSchema,
  type administratorUpdateSchema,
} from "@thermis/shared";
import type { z } from "zod";
import type { Actor } from "../../context.js";
import {
  administratorExistsError,
  assertCanDelete,
  assertCanUpdate,
  type Administrator,
  type AdministratorWithRoles,
  type Caller,
} from "../../domain/administrators/administrator.js";
import { AppError } from "../../lib/errors.js";
import { onUniqueViolation } from "../common/unique-violation.js";
import type { AdministratorRepository } from "./ports.js";

export type AdministratorInvite = z.output<typeof administratorInputSchema>;
export type AdministratorChange = z.output<typeof administratorUpdateSchema>;

export function toAdministratorRow(a: AdministratorWithRoles): AdministratorDto {
  return {
    id: a.id,
    email: a.email,
    displayName: a.displayName,
    status: a.status,
    roles: a.roles,
    linked: !!a.subject,
    lastLoginAt: a.lastLoginAt?.toISOString() ?? null,
    createdAt: a.createdAt.toISOString(),
  };
}

export class AdministratorService {
  constructor(private readonly repository: AdministratorRepository) {}

  roles(): RoleDto[] {
    return Object.entries(ROLE_DEFINITIONS).map(([key, d]) => ({ key: key as RoleKey, ...d }));
  }

  async list(): Promise<AdministratorDto[]> {
    return (await this.repository.list()).map(toAdministratorRow);
  }

  /** Returns the stored row (not a DTO), as the API always has. */
  invite(input: AdministratorInvite, actor: Actor): Promise<Administrator> {
    return this.repository
      .inTransaction(async (uow) => {
        const a = await uow.invite(input.email, input.displayName, input.roles);
        await uow.audit(actor, {
          action: "administrator.invited",
          targetType: "administrator",
          targetId: a.id,
          targetName: a.email,
          details: { roles: input.roles },
        });
        return a;
      })
      .catch(onUniqueViolation(administratorExistsError));
  }

  /** Suspending also ends the administrator's sessions. */
  async update(id: string, change: AdministratorChange, caller: Caller, actor: Actor): Promise<void> {
    assertCanUpdate(caller, id, change);
    const existing = await this.repository.findById(id);
    if (!existing) throw AppError.notFound("Administrator");
    await this.repository.inTransaction(async (uow) => {
      await uow.update(id, {
        ...(change.displayName ? { displayName: change.displayName } : {}),
        ...(change.status ? { status: change.status } : {}),
      });
      if (change.roles) await uow.replaceRoles(id, change.roles);
      if (change.status === "SUSPENDED") await uow.revokeOpenSessions(id, new Date());
      await uow.audit(actor, {
        action: "administrator.updated",
        targetType: "administrator",
        targetId: id,
        targetName: existing.email,
        details: { roles: { from: existing.roles, to: change.roles }, status: { from: existing.status, to: change.status } },
      });
    });
  }

  async delete(id: string, caller: Caller, actor: Actor): Promise<void> {
    assertCanDelete(caller, id);
    const a = await this.repository.findById(id);
    if (!a) throw AppError.notFound("Administrator");
    await this.repository.inTransaction(async (uow) => {
      await uow.delete(id);
      await uow.audit(actor, { action: "administrator.deleted", targetType: "administrator", targetId: id, targetName: a.email });
    });
  }
}
