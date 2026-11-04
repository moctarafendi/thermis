import type { ApiResourceDto, ApiResourceInput, ScopeDto, TokenPolicyDto, TokenPolicyInput, ScopeInput } from "@thermis/shared";
import { apiResourceInputSchema, permissionInputSchema, scopeInputSchema, tokenPolicyInputSchema } from "@thermis/shared";
import type { z } from "zod";
import type { Actor, AppContext } from "../../context.js";
import { AppError } from "../../lib/errors.js";
import { Prisma } from "../../lib/prisma.js";
import { diff } from "../../security/redact.js";
import { audit, recordHistory } from "../audit/audit.service.js";

type ScopeData = z.output<typeof scopeInputSchema>;
type ApiResourceData = z.output<typeof apiResourceInputSchema>;
type TokenPolicyData = z.output<typeof tokenPolicyInputSchema>;

const unique = (err: unknown, message: string) => {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw AppError.conflict(message);
  throw err;
};

/**
 * Scope, API resource, permission and token-policy catalog. These are Thermis
 * concepts: Hydra itself only knows the scope strings and audiences stored on each
 * client, which the application service validates against this catalog.
 */
export class CatalogService {
  constructor(private readonly ctx: AppContext) {}

  // ─────────────── scopes ───────────────

  async listScopes(): Promise<ScopeDto[]> {
    const rows = await this.ctx.db.scope.findMany({
      include: { apiResource: true, _count: { select: { applications: true } } },
      orderBy: [{ kind: "asc" }, { name: "asc" }],
    });
    return rows.map((s) => ({
      id: s.id,
      name: s.name,
      displayName: s.displayName,
      description: s.description ?? "",
      kind: s.kind,
      apiResourceId: s.apiResourceId,
      apiResourceName: s.apiResource?.name ?? null,
      claims: s.claims,
      system: s.system,
      showInConsent: s.showInConsent,
      applicationCount: s._count.applications,
    }));
  }

  async createScope(input: ScopeData, actor: Actor) {
    await this.assertResource(input.apiResourceId);
    const scope = await this.ctx.db
      .$transaction(async (tx) => {
        const s = await tx.scope.create({ data: { ...input, description: input.description || null, apiResourceId: input.apiResourceId ?? null } });
        await recordHistory(tx, actor, "SCOPE", s.id, input, "Scope created");
        await audit(tx, actor, { action: "scope.created", targetType: "scope", targetId: s.id, targetName: s.name, details: input });
        return s;
      })
      .catch((e) => unique(e, `Scope '${input.name}' already exists`));
    return scope;
  }

  async updateScope(id: string, input: ScopeData, actor: Actor) {
    const existing = await this.ctx.db.scope.findUnique({ where: { id }, include: { _count: { select: { applications: true } } } });
    if (!existing) throw AppError.notFound("Scope");
    if (existing.name !== input.name && existing._count.applications > 0) {
      throw AppError.conflict("A scope that is assigned to applications cannot be renamed (clients reference it by name)");
    }
    if (existing.system && (existing.name !== input.name || existing.kind !== input.kind)) {
      throw AppError.conflict("Built-in OpenID Connect scopes cannot be renamed or change kind");
    }
    await this.assertResource(input.apiResourceId);
    return this.ctx.db
      .$transaction(async (tx) => {
        const s = await tx.scope.update({ where: { id }, data: { ...input, description: input.description || null, apiResourceId: input.apiResourceId ?? null } });
        const before = { name: existing.name, displayName: existing.displayName, description: existing.description ?? "", kind: existing.kind, apiResourceId: existing.apiResourceId, claims: existing.claims, showInConsent: existing.showInConsent };
        await recordHistory(tx, actor, "SCOPE", id, input, "Scope updated");
        await audit(tx, actor, { action: "scope.updated", targetType: "scope", targetId: id, targetName: s.name, details: { changes: diff(before, { ...input, apiResourceId: input.apiResourceId ?? null }) } });
        return s;
      })
      .catch((e) => unique(e, `Scope '${input.name}' already exists`));
  }

  async deleteScope(id: string, actor: Actor) {
    const s = await this.ctx.db.scope.findUnique({ where: { id }, include: { _count: { select: { applications: true } } } });
    if (!s) throw AppError.notFound("Scope");
    if (s.system) throw AppError.conflict("Built-in OpenID Connect scopes cannot be deleted");
    if (s._count.applications) throw AppError.conflict(`Scope is allowed for ${s._count.applications} application(s); remove it from them first`);
    await this.ctx.db.$transaction(async (tx) => {
      await tx.scope.delete({ where: { id } });
      await audit(tx, actor, { action: "scope.deleted", targetType: "scope", targetId: id, targetName: s.name });
    });
  }

  private async assertResource(id: string | null | undefined) {
    if (!id) return;
    if (!(await this.ctx.db.apiResource.count({ where: { id } }))) throw AppError.validation([{ path: "apiResourceId", message: "Unknown API resource" }]);
  }

  // ─────────────── API resources & permissions ───────────────

  async listResources(): Promise<ApiResourceDto[]> {
    const rows = await this.ctx.db.apiResource.findMany({
      include: { scopes: { select: { id: true, name: true } }, permissions: { orderBy: { name: "asc" } }, _count: { select: { applications: true } } },
      orderBy: { name: "asc" },
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      audience: r.audience,
      description: r.description ?? "",
      enabled: r.enabled,
      scopes: r.scopes,
      permissions: r.permissions.map((p) => ({ id: p.id, name: p.name, description: p.description ?? "" })),
      applicationCount: r._count.applications,
    }));
  }

  async createResource(input: ApiResourceData, actor: Actor) {
    return this.ctx.db
      .$transaction(async (tx) => {
        const r = await tx.apiResource.create({ data: { ...input, description: input.description || null } });
        await recordHistory(tx, actor, "API_RESOURCE", r.id, input, "API resource created");
        await audit(tx, actor, { action: "api_resource.created", targetType: "api_resource", targetId: r.id, targetName: r.name, details: input });
        return r;
      })
      .catch((e) => unique(e, "An API resource with this name or audience already exists"));
  }

  async updateResource(id: string, input: ApiResourceData, actor: Actor) {
    const existing = await this.ctx.db.apiResource.findUnique({ where: { id }, include: { _count: { select: { applications: true } } } });
    if (!existing) throw AppError.notFound("API resource");
    if (existing.audience !== input.audience && existing._count.applications) {
      throw AppError.conflict("The audience of a resource assigned to applications cannot change (it is part of their Hydra configuration)");
    }
    return this.ctx.db
      .$transaction(async (tx) => {
        const r = await tx.apiResource.update({ where: { id }, data: { ...input, description: input.description || null } });
        await recordHistory(tx, actor, "API_RESOURCE", id, input, "API resource updated");
        await audit(tx, actor, {
          action: "api_resource.updated",
          targetType: "api_resource",
          targetId: id,
          targetName: r.name,
          details: { changes: diff({ name: existing.name, audience: existing.audience, description: existing.description ?? "", enabled: existing.enabled }, input) },
        });
        return r;
      })
      .catch((e) => unique(e, "An API resource with this name or audience already exists"));
  }

  async deleteResource(id: string, actor: Actor) {
    const r = await this.ctx.db.apiResource.findUnique({ where: { id }, include: { _count: { select: { applications: true, scopes: true } } } });
    if (!r) throw AppError.notFound("API resource");
    if (r._count.applications) throw AppError.conflict(`Resource is an allowed audience of ${r._count.applications} application(s)`);
    if (r._count.scopes) throw AppError.conflict("Delete or reassign the resource's scopes first");
    await this.ctx.db.$transaction(async (tx) => {
      await tx.apiResource.delete({ where: { id } });
      await audit(tx, actor, { action: "api_resource.deleted", targetType: "api_resource", targetId: id, targetName: r.name });
    });
  }

  async addPermission(resourceId: string, input: z.output<typeof permissionInputSchema>, actor: Actor) {
    const r = await this.ctx.db.apiResource.findUnique({ where: { id: resourceId } });
    if (!r) throw AppError.notFound("API resource");
    return this.ctx.db
      .$transaction(async (tx) => {
        const p = await tx.resourcePermission.create({ data: { apiResourceId: resourceId, name: input.name, description: input.description || null } });
        await audit(tx, actor, { action: "permission.created", targetType: "api_resource", targetId: resourceId, targetName: r.name, details: { permission: input.name } });
        return p;
      })
      .catch((e) => unique(e, `Permission '${input.name}' already exists on this resource`));
  }

  async deletePermission(resourceId: string, permissionId: string, actor: Actor) {
    const p = await this.ctx.db.resourcePermission.findFirst({ where: { id: permissionId, apiResourceId: resourceId } });
    if (!p) throw AppError.notFound("Permission");
    await this.ctx.db.$transaction(async (tx) => {
      await tx.resourcePermission.delete({ where: { id: permissionId } });
      await audit(tx, actor, { action: "permission.deleted", targetType: "api_resource", targetId: resourceId, details: { permission: p.name } });
    });
  }

  // ─────────────── token policies ───────────────

  async listPolicies(): Promise<TokenPolicyDto[]> {
    const rows = await this.ctx.db.tokenPolicy.findMany({ include: { _count: { select: { applications: true } } }, orderBy: [{ system: "desc" }, { name: "asc" }] });
    return rows.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description ?? "",
      accessTokenTtl: p.accessTokenTtl,
      idTokenTtl: p.idTokenTtl,
      refreshTokenTtl: p.refreshTokenTtl,
      clientCredentialsTtl: p.clientCredentialsTtl,
      issueRefreshToken: p.issueRefreshToken,
      accessTokenStrategy: p.accessTokenStrategy as "opaque" | "jwt",
      system: p.system,
      applicationCount: p._count.applications,
    }));
  }

  async createPolicy(input: TokenPolicyData, actor: Actor) {
    return this.ctx.db
      .$transaction(async (tx) => {
        const p = await tx.tokenPolicy.create({ data: { ...input, description: input.description || null } });
        await recordHistory(tx, actor, "TOKEN_POLICY", p.id, input, "Token policy created");
        await audit(tx, actor, { action: "token_policy.created", targetType: "token_policy", targetId: p.id, targetName: p.name, details: input });
        return p;
      })
      .catch((e) => unique(e, `Token policy '${input.name}' already exists`));
  }

  /**
   * Policy edits apply to Hydra only when an application is next saved (Hydra stores
   * lifespans per client). The response lists affected applications so the portal can
   * prompt a re-apply.
   */
  async updatePolicy(id: string, input: TokenPolicyData, actor: Actor) {
    const existing = await this.ctx.db.tokenPolicy.findUnique({ where: { id }, include: { applications: { select: { id: true, name: true } } } });
    if (!existing) throw AppError.notFound("Token policy");
    const policy = await this.ctx.db
      .$transaction(async (tx) => {
        const p = await tx.tokenPolicy.update({ where: { id }, data: { ...input, description: input.description || null } });
        await recordHistory(tx, actor, "TOKEN_POLICY", id, input, "Token policy updated");
        await audit(tx, actor, {
          action: "authentication_configuration.changed",
          targetType: "token_policy",
          targetId: id,
          targetName: p.name,
          details: {
            changes: diff(
              { name: existing.name, description: existing.description ?? "", accessTokenTtl: existing.accessTokenTtl, idTokenTtl: existing.idTokenTtl, refreshTokenTtl: existing.refreshTokenTtl, clientCredentialsTtl: existing.clientCredentialsTtl, issueRefreshToken: existing.issueRefreshToken, accessTokenStrategy: existing.accessTokenStrategy },
              input,
            ),
          },
        });
        return p;
      })
      .catch((e) => unique(e, `Token policy '${input.name}' already exists`));
    return { policy, affectedApplications: existing.applications };
  }

  async deletePolicy(id: string, actor: Actor) {
    const p = await this.ctx.db.tokenPolicy.findUnique({ where: { id }, include: { _count: { select: { applications: true } } } });
    if (!p) throw AppError.notFound("Token policy");
    if (p.system) throw AppError.conflict("The default token policy cannot be deleted");
    if (p._count.applications) throw AppError.conflict(`Policy is used by ${p._count.applications} application(s)`);
    await this.ctx.db.$transaction(async (tx) => {
      await tx.tokenPolicy.delete({ where: { id } });
      await audit(tx, actor, { action: "token_policy.deleted", targetType: "token_policy", targetId: id, targetName: p.name });
    });
  }
}

export type { ScopeInput, ApiResourceInput, TokenPolicyInput };
