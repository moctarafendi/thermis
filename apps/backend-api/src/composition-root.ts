// Composition root (≈ the service registrations in Program.cs / Startup.ConfigureServices).
// The only place that picks concrete implementations for the ports in src/application.
// Modules not yet moved to the layered structure still receive AppContext directly.
import { ApplicationCommandService } from "./application/applications/application-command.service.js";
import { ApplicationProvisioner } from "./application/applications/application-provisioner.js";
import { ApplicationQueryService } from "./application/applications/application-query.service.js";
import type { AppContext } from "./context.js";
import { GatewayOidcEndpointsProvider } from "./infrastructure/oidc/oidc-endpoints.provider.js";
import { PrismaApplicationRepository } from "./infrastructure/persistence/prisma-application.repository.js";
import { PrismaAuditTrail } from "./infrastructure/persistence/prisma-audit-trail.js";

export interface ApplicationServices {
  queries: ApplicationQueryService;
  commands: ApplicationCommandService;
}

export function createApplicationServices(ctx: AppContext): ApplicationServices {
  const repository = new PrismaApplicationRepository(ctx.db);
  const auditTrail = new PrismaAuditTrail(ctx.db);
  const oidc = new GatewayOidcEndpointsProvider(ctx.hydra);
  const queries = new ApplicationQueryService(repository, ctx.hydra, oidc);
  const provisioner = new ApplicationProvisioner(repository, ctx.hydra, auditTrail, ctx.logger);
  const commands = new ApplicationCommandService(repository, ctx.hydra, auditTrail, provisioner, queries, ctx.logger);
  return { queries, commands };
}
