import type { Actor } from "../../context.js";
import type { ConfigEntityType, Db, Prisma, Tx } from "../../lib/prisma.js";
import { redact } from "../../security/redact.js";

export interface AuditEntry {
  action: string;
  targetType: string;
  targetId?: string | null;
  targetName?: string | null;
  outcome?: "SUCCESS" | "FAILURE";
  details?: unknown;
}

/**
 * Writes audit events. Details are always passed through `redact` so passwords,
 * tokens, client secrets and private keys can never be persisted.
 */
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
      userAgent: actor.userAgent?.slice(0, 300) ?? null,
      requestId: actor.requestId ?? null,
    },
  });
}

/** Best-effort audit for failures: never throws (the original error is what matters). */
export async function auditFailure(db: Db, actor: Actor, entry: AuditEntry, error: unknown): Promise<void> {
  try {
    await audit(db, actor, {
      ...entry,
      outcome: "FAILURE",
      details: { ...(entry.details as object | undefined), error: (error as Error)?.message?.slice(0, 500) },
    });
  } catch {
    /* swallow */
  }
}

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
