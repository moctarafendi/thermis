// Use cases for token policies (token lifespans and format shared by applications).
import type { AffectedApplicationsDto, TokenPolicyDto } from "@thermis/shared";
import type { Actor } from "../../context.js";
import type { TokenPolicy } from "../../domain/catalog/catalog.js";
import { assertCanDeletePolicy, policyNameTakenError, policySnapshot } from "../../domain/catalog/catalog.rules.js";
import { AppError } from "../../lib/errors.js";
import { diff } from "../../security/redact.js";
import { onUniqueViolation } from "../common/unique-violation.js";
import { toTokenPolicyColumns, toTokenPolicyDto } from "./catalog.mapper.js";
import type { TokenPolicyRepository } from "./ports.js";
import type { TokenPolicyData } from "./types.js";

export interface TokenPolicyUpdateResult extends AffectedApplicationsDto {
  policy: TokenPolicy;
}

export class TokenPolicyService {
  constructor(private readonly repository: TokenPolicyRepository) {}

  async list(): Promise<TokenPolicyDto[]> {
    return (await this.repository.list()).map(toTokenPolicyDto);
  }

  /** Returns the stored row (not a DTO), as the API always has. */
  async create(input: TokenPolicyData, actor: Actor): Promise<TokenPolicy> {
    return this.repository
      .inTransaction(async (uow) => {
        const p = await uow.create(toTokenPolicyColumns(input));
        await uow.recordHistory(actor, p.id, input, "Token policy created");
        await uow.audit(actor, {
          action: "token_policy.created",
          targetType: "token_policy",
          targetId: p.id,
          targetName: p.name,
          details: input,
        });
        return p;
      })
      .catch(onUniqueViolation(() => policyNameTakenError(input.name)));
  }

  /**
   * Policy edits apply to Hydra only when an application is next saved (Hydra stores lifespans
   * per client). The result lists the affected applications so the portal can prompt a re-apply.
   */
  async update(id: string, input: TokenPolicyData, actor: Actor): Promise<TokenPolicyUpdateResult> {
    const existing = await this.repository.findWithApplications(id);
    if (!existing) throw AppError.notFound("Token policy");
    const policy = await this.repository
      .inTransaction(async (uow) => {
        const p = await uow.update(id, toTokenPolicyColumns(input));
        await uow.recordHistory(actor, id, input, "Token policy updated");
        const changes = diff(policySnapshot(existing), input);
        await uow.audit(actor, {
          action: "authentication_configuration.changed",
          targetType: "token_policy",
          targetId: id,
          targetName: p.name,
          details: { changes },
        });
        return p;
      })
      .catch(onUniqueViolation(() => policyNameTakenError(input.name)));
    return { policy, affectedApplications: existing.applications };
  }

  async delete(id: string, actor: Actor): Promise<void> {
    const p = await this.repository.findById(id);
    if (!p) throw AppError.notFound("Token policy");
    assertCanDeletePolicy(p);
    await this.repository.inTransaction(async (uow) => {
      await uow.delete(id);
      await uow.audit(actor, { action: "token_policy.deleted", targetType: "token_policy", targetId: id, targetName: p.name });
    });
  }
}
