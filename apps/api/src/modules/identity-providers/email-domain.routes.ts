import { Router } from "express";
import { emailDomainInputSchema, type EmailDomainData, type EmailDomainDto } from "@thermis/shared";
import type { Actor, AppContext } from "../../context.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";
import { AppError } from "../../lib/errors.js";
import { Prisma } from "../../lib/prisma.js";
import { diff } from "../../security/redact.js";
import { audit } from "../audit/audit.service.js";

const include = { provider: { select: { id: true, name: true, type: true, status: true } } } as const;
type Row = Prisma.EmailDomainGetPayload<{ include: typeof include }>;

const toDto = (d: Row): EmailDomainDto => ({
  id: d.id,
  domain: d.domain,
  providerId: d.providerId,
  providerName: d.provider.name,
  providerType: d.provider.type,
  providerStatus: d.provider.status,
  groupLabel: d.groupLabel ?? "",
  isActive: d.isActive,
  description: d.description ?? "",
  updatedAt: d.updatedAt.toISOString(),
});

const columns = (i: EmailDomainData) => ({
  domain: i.domain,
  providerId: i.providerId,
  groupLabel: i.groupLabel || null,
  isActive: i.isActive,
  description: i.description || null,
});

/**
 * E-mail domains for home-realm discovery (the Duende `RegisteredDomains` table):
 * the login page routes `user@<domain>` to the provider mapped here.
 * Governed by the identity-provider permissions.
 */
export class EmailDomainService {
  constructor(private readonly ctx: AppContext) {}

  async list(): Promise<EmailDomainDto[]> {
    const rows = await this.ctx.db.emailDomain.findMany({ include, orderBy: { domain: "asc" } });
    return rows.map(toDto);
  }

  async create(input: EmailDomainData, actor: Actor): Promise<EmailDomainDto> {
    await this.assertProvider(input.providerId);
    const row = await this.ctx.db
      .$transaction(async (tx) => {
        const d = await tx.emailDomain.create({ data: columns(input), include });
        await audit(tx, actor, { action: "email_domain.created", targetType: "email_domain", targetId: d.id, targetName: d.domain, details: { ...input, provider: d.provider.name } });
        return d;
      })
      .catch(conflict(input.domain));
    return toDto(row);
  }

  async update(id: string, input: EmailDomainData, actor: Actor): Promise<EmailDomainDto> {
    const existing = await this.ctx.db.emailDomain.findUnique({ where: { id } });
    if (!existing) throw AppError.notFound("E-mail domain");
    await this.assertProvider(input.providerId);
    const row = await this.ctx.db
      .$transaction(async (tx) => {
        const d = await tx.emailDomain.update({ where: { id }, data: columns(input), include });
        const before = { domain: existing.domain, providerId: existing.providerId, groupLabel: existing.groupLabel ?? "", isActive: existing.isActive, description: existing.description ?? "" };
        await audit(tx, actor, { action: "email_domain.updated", targetType: "email_domain", targetId: id, targetName: d.domain, details: { changes: diff(before, input) } });
        return d;
      })
      .catch(conflict(input.domain));
    return toDto(row);
  }

  async delete(id: string, actor: Actor): Promise<void> {
    const existing = await this.ctx.db.emailDomain.findUnique({ where: { id } });
    if (!existing) throw AppError.notFound("E-mail domain");
    await this.ctx.db.$transaction(async (tx) => {
      await tx.emailDomain.delete({ where: { id } });
      await audit(tx, actor, { action: "email_domain.deleted", targetType: "email_domain", targetId: id, targetName: existing.domain });
    });
  }

  private async assertProvider(providerId: string) {
    const p = await this.ctx.db.identityProvider.findUnique({ where: { id: providerId }, select: { type: true } });
    if (!p) throw AppError.validation([{ path: "providerId", message: "Identity provider not found" }]);
    if (p.type === "LOCAL") throw AppError.validation([{ path: "providerId", message: "Local accounts do not need a domain mapping" }]);
  }
}

const conflict = (domain: string) => (err: unknown) => {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw AppError.conflict(`Domain '${domain}' is already mapped`);
  throw err;
};

export function emailDomainRouter(ctx: AppContext): Router {
  const r = Router();
  const svc = new EmailDomainService(ctx);
  r.get("/", requirePermission("identity-providers:read"), async (_req, res) => res.json(await svc.list()));
  r.post("/", requirePermission("identity-providers:write"), async (req, res) => res.status(201).json(await svc.create(parse(emailDomainInputSchema, req.body), actorOf(req))));
  r.put("/:id", requirePermission("identity-providers:write"), async (req, res) => res.json(await svc.update(uuidParam(req), parse(emailDomainInputSchema, req.body), actorOf(req))));
  r.delete("/:id", requirePermission("identity-providers:write"), async (req, res) => {
    await svc.delete(uuidParam(req), actorOf(req));
    res.status(204).end();
  });
  return r;
}
