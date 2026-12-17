// PostgreSQL ↔ Hydra reconciliation. Every action can change application statuses.
import type { ReconciliationReportDto } from "@thermis/shared";
import { api } from "@/lib/api";
import { qk, useApiMutation } from "@/lib/queries";

const keys = [qk.applicationsAll, qk.dashboard];

export const useRunReconciliation = () =>
  useApiMutation(() => api<ReconciliationReportDto>("/reconciliation/run", { method: "POST" }), keys);
export const useRestoreApplication = () =>
  useApiMutation((applicationId: string) => api(`/reconciliation/applications/${applicationId}/restore`, { method: "POST" }), keys);
export const useDeleteOrphanClient = () =>
  useApiMutation((clientId: string) => api(`/reconciliation/orphans/${encodeURIComponent(clientId)}`, { method: "DELETE" }), keys);
