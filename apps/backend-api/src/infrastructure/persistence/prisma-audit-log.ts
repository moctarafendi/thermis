// Writes audit events and configuration history with Prisma. Used by every repository's unit of
// work (inside its transaction) and by PrismaAuditTrail (outside, for failures).
// Details and snapshots always pass through `redact`, so passwords, tokens, client secrets and
// private keys can never be persisted.
import type { Actor } from "../../context.js";
import { failureEntry, MAX_USER_AGENT_LENGTH, type AuditEntry } from "../../domain/audit/audit-entry.js";
import type { ConfigEntityType, Db, Prisma, Tx } from "../../lib/prisma.js";
import { redact } from "../../security/redact.js";

export type { AuditEntry };

export async function audit(db: Db | Tx, actor: Actor, entry: AuditEntry): Promise<void> {
  await db.auditLog.create({
    data: {
      actorType: actor.type,
      actorId: actor.id,
      actorEmail: actor.email,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId ?? null,
      targetName: entry.targetName ?? null,
      outcome: entry.outcome ?? "SUCCESS",
      details: entry.details === undefined ? undefined : (redact(entry.details) as Prisma.InputJsonValue),
      ipAddress: actor.ipAddress ?? null,
      userAgent: actor.userAgent?.slice(0, MAX_USER_AGENT_LENGTH) ?? null,
      requestId: actor.requestId ?? null,
    },
  });
}

/** Best-effort audit for failures: never throws (the original error is what matters). */
export async function auditFailure(db: Db, actor: Actor, entry: AuditEntry, error: unknown): Promise<void> {
  try {
    await audit(db, actor, failureEntry(entry, error));
  } catch {
    /* swallow */
  }
}

/** Appends the next version of an entity's configuration history and returns that version. */
export async function recordHistory(
  tx: Tx,
  actor: Actor,
  entityType: ConfigEntityType,
  entityId: string,
  snapshot: unknown,
  changeSummary: string,
): Promise<number> {
  const last = await tx.configurationHistory.findFirst({
    where: { entityType, entityId },
    orderBy: { version: "desc" },
    select: { version: true },
  });
  const version = (last?.version ?? 0) + 1;
  await tx.configurationHistory.create({
    data: {
      entityType,
      entityId,
      version,
      snapshot: redact(snapshot) as Prisma.InputJsonValue,
      changeSummary,
      changedById: actor.id,
      changedByEmail: actor.email,
    },
  });
  return version;
}
