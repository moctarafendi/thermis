// Use cases for API resources (OAuth2 audiences) and their permissions.
import type { ApiResourceDto } from "@thermis/shared";
import type { Actor } from "../../context.js";
import type { ApiResource, ResourcePermission } from "../../domain/catalog/catalog.js";
import {
  assertCanDeleteResource,
  assertCanUpdateResource,
  permissionTakenError,
  resourceSnapshot,
  resourceTakenError,
} from "../../domain/catalog/catalog.rules.js";
import { AppError } from "../../lib/errors.js";
import { diff } from "../../security/redact.js";
import { onUniqueViolation } from "../common/unique-violation.js";
import { toApiResourceColumns, toApiResourceDto, toPermissionColumns } from "./catalog.mapper.js";
import type { ApiResourceRepository } from "./ports.js";
import type { ApiResourceData, PermissionData } from "./types.js";

export class ApiResourceService {
  constructor(private readonly repository: ApiResourceRepository) {}

  async list(): Promise<ApiResourceDto[]> {
    return (await this.repository.list()).map(toApiResourceDto);
  }

  /** Returns the stored row (not a DTO), as the API always has. */
  async create(input: ApiResourceData, actor: Actor): Promise<ApiResource> {
    return this.repository
      .inTransaction(async (uow) => {
        const r = await uow.create(toApiResourceColumns(input));
        await uow.recordHistory(actor, r.id, input, "API resource created");
        await uow.audit(actor, {
          action: "api_resource.created",
          targetType: "api_resource",
          targetId: r.id,
          targetName: r.name,
          details: input,
        });
        return r;
      })
      .catch(onUniqueViolation(resourceTakenError));
  }

  async update(id: string, input: ApiResourceData, actor: Actor): Promise<ApiResource> {
    const existing = await this.repository.findById(id);
    if (!existing) throw AppError.notFound("API resource");
    assertCanUpdateResource(existing, input);
    return this.repository
      .inTransaction(async (uow) => {
        const r = await uow.update(id, toApiResourceColumns(input));
        await uow.recordHistory(actor, id, input, "API resource updated");
        const changes = diff(resourceSnapshot(existing), input);
        await uow.audit(actor, {
          action: "api_resource.updated",
          targetType: "api_resource",
          targetId: id,
          targetName: r.name,
          details: { changes },
        });
        return r;
      })
      .catch(onUniqueViolation(resourceTakenError));
  }

  async delete(id: string, actor: Actor): Promise<void> {
    const r = await this.repository.findById(id);
    if (!r) throw AppError.notFound("API resource");
    assertCanDeleteResource(r);
    await this.repository.inTransaction(async (uow) => {
      await uow.delete(id);
      await uow.audit(actor, { action: "api_resource.deleted", targetType: "api_resource", targetId: id, targetName: r.name });
    });
  }

  async addPermission(resourceId: string, input: PermissionData, actor: Actor): Promise<ResourcePermission> {
    const r = await this.repository.findById(resourceId);
    if (!r) throw AppError.notFound("API resource");
    return this.repository
      .inTransaction(async (uow) => {
        const p = await uow.createPermission(toPermissionColumns(resourceId, input));
        await uow.audit(actor, {
          action: "permission.created",
          targetType: "api_resource",
          targetId: resourceId,
          targetName: r.name,
          details: { permission: input.name },
        });
        return p;
      })
      .catch(onUniqueViolation(() => permissionTakenError(input.name)));
  }

  async deletePermission(resourceId: string, permissionId: string, actor: Actor): Promise<void> {
    const p = await this.repository.findPermission(resourceId, permissionId);
    if (!p) throw AppError.notFound("Permission");
    await this.repository.inTransaction(async (uow) => {
      await uow.deletePermission(permissionId);
      // No targetName here (unlike permission.created): kept as the API has always recorded it.
      await uow.audit(actor, {
        action: "permission.deleted",
        targetType: "api_resource",
        targetId: resourceId,
        details: { permission: p.name },
      });
    });
  }
}
