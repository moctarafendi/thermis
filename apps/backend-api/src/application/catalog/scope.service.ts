// Use cases for scopes. Applications are validated against this catalog when they are saved.
import type { ScopeDto } from "@thermis/shared";
import type { Actor } from "../../context.js";
import type { Scope } from "../../domain/catalog/catalog.js";
import {
  assertCanDeleteScope,
  assertCanUpdateScope,
  scopeNameTakenError,
  scopeSnapshot,
  unknownApiResourceError,
} from "../../domain/catalog/catalog.rules.js";
import { AppError } from "../../lib/errors.js";
import { diff } from "../../security/redact.js";
import { onUniqueViolation } from "../common/unique-violation.js";
import { toScopeColumns, toScopeDto } from "./catalog.mapper.js";
import type { ScopeRepository } from "./ports.js";
import type { ScopeData } from "./types.js";

export class ScopeService {
  constructor(private readonly repository: ScopeRepository) {}

  async list(): Promise<ScopeDto[]> {
    return (await this.repository.list()).map(toScopeDto);
  }

  /** Returns the stored row (not a DTO), as the API always has. */
  async create(input: ScopeData, actor: Actor): Promise<Scope> {
    await this.assertResourceExists(input.apiResourceId);
    return this.repository
      .inTransaction(async (uow) => {
        const s = await uow.create(toScopeColumns(input));
        await uow.recordHistory(actor, s.id, input, "Scope created");
        await uow.audit(actor, { action: "scope.created", targetType: "scope", targetId: s.id, targetName: s.name, details: input });
        return s;
      })
      .catch(onUniqueViolation(() => scopeNameTakenError(input.name)));
  }

  async update(id: string, input: ScopeData, actor: Actor): Promise<Scope> {
    const existing = await this.repository.findById(id);
    if (!existing) throw AppError.notFound("Scope");
    assertCanUpdateScope(existing, input);
    await this.assertResourceExists(input.apiResourceId);
    return this.repository
      .inTransaction(async (uow) => {
        const s = await uow.update(id, toScopeColumns(input));
        await uow.recordHistory(actor, id, input, "Scope updated");
        const changes = diff(scopeSnapshot(existing), { ...input, apiResourceId: input.apiResourceId ?? null });
        await uow.audit(actor, { action: "scope.updated", targetType: "scope", targetId: id, targetName: s.name, details: { changes } });
        return s;
      })
      .catch(onUniqueViolation(() => scopeNameTakenError(input.name)));
  }

  async delete(id: string, actor: Actor): Promise<void> {
    const s = await this.repository.findById(id);
    if (!s) throw AppError.notFound("Scope");
    assertCanDeleteScope(s);
    await this.repository.inTransaction(async (uow) => {
      await uow.delete(id);
      await uow.audit(actor, { action: "scope.deleted", targetType: "scope", targetId: id, targetName: s.name });
    });
  }

  private async assertResourceExists(id: string | null | undefined): Promise<void> {
    if (id && !(await this.repository.apiResourceExists(id))) throw unknownApiResourceError();
  }
}
