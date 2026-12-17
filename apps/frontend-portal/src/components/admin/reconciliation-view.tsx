"use client";

import Link from "next/link";
import { useState } from "react";
import { CheckCircle2, Loader2, RefreshCcwDot } from "lucide-react";
import { toast } from "sonner";
import type { ReconciliationReportDto } from "@thermis/shared";
import { ConfirmAction } from "@/components/common/confirm";
import { EmptyState, PageHeader, Section } from "@/components/common/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { useDeleteOrphanClient, useRestoreApplication, useRunReconciliation } from "@/lib/mutations/reconciliation";
import { formatDate } from "@/lib/format";

export function ReconciliationView() {
  const runReconciliation = useRunReconciliation();
  const restore = useRestoreApplication();
  const deleteOrphan = useDeleteOrphanClient();
  const [report, setReport] = useState<ReconciliationReportDto | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      setReport(await runReconciliation.mutateAsync());
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const issues = report
    ? report.drifted.length + report.missingInHydra.length + report.orphanedInHydra.length + report.staleProvisioning.length
    : 0;
  return (
    <>
      <PageHeader
        title="Reconciliation"
        description="Compares the desired state recorded by Thermis with the live configuration in Hydra. Detection also runs automatically on a schedule (every 10 minutes by default); repairs are always explicit."
        actions={
          <Button onClick={run} disabled={busy}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : <RefreshCcwDot className="size-4" />} Run reconciliation
          </Button>
        }
      />
      {!report ? (
        <EmptyState
          icon={RefreshCcwDot}
          title="No report yet"
          description="Run reconciliation to check every OAuth client in Hydra against Thermis."
        />
      ) : (
        <div className="grid gap-6">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            {issues === 0 ? (
              <span className="inline-flex items-center gap-2 font-medium text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="size-4" /> Everything is in sync
              </span>
            ) : (
              <span className="font-medium">{issues} issue(s) found</span>
            )}
            <Badge variant="secondary" className="font-normal">
              {report.inSync} in sync
            </Badge>
            <span className="text-muted-foreground">Checked {formatDate(report.checkedAt)}</span>
          </div>
          {report.drifted.length > 0 && (
            <Section title="Changed outside Thermis" description="Hydra's configuration differs from the last configuration Thermis wrote.">
              <ul className="divide-y">
                {report.drifted.map((d) => (
                  <li key={d.applicationId} className="flex flex-col justify-between gap-2 py-3 sm:flex-row sm:items-center">
                    <div>
                      <Link href={`/applications/${d.applicationId}`} className="font-medium hover:underline">
                        {d.name}
                      </Link>
                      <div className="text-xs text-muted-foreground">
                        Fields: <span className="font-mono">{d.fields.join(", ") || "unknown"}</span>
                      </div>
                    </div>
                    <ConfirmAction
                      destructive={false}
                      trigger={
                        <Button size="sm" variant="outline">
                          Restore Thermis configuration
                        </Button>
                      }
                      title={`Restore ${d.name}?`}
                      description="Re-applies the last configuration recorded in Thermis' history to Hydra, overwriting the out-of-band change."
                      confirmLabel="Restore"
                      onConfirm={async () => {
                        try {
                          await restore.mutateAsync(d.applicationId);
                          toast.success("Configuration restored");
                          await run();
                        } catch (err) {
                          toast.error(errorMessage(err));
                        }
                      }}
                    />
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {report.missingInHydra.length > 0 && (
            <Section
              title="Missing in Hydra"
              description="Registered in Thermis but the OAuth client no longer exists in Hydra. Delete and re-register, or restore Hydra from backup."
            >
              <ul className="divide-y">
                {report.missingInHydra.map((m) => (
                  <li key={m.applicationId} className="py-2.5 text-sm">
                    <Link className="font-medium hover:underline" href={`/applications/${m.applicationId}`}>
                      {m.name}
                    </Link>{" "}
                    <span className="font-mono text-xs text-muted-foreground">{m.clientId}</span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {report.orphanedInHydra.length > 0 && (
            <Section
              title="Orphaned Thermis clients in Hydra"
              description="Created by Thermis but no longer referenced (for example after a failed compensation)."
            >
              <ul className="divide-y">
                {report.orphanedInHydra.map((o) => (
                  <li key={o.clientId} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                    <span>
                      {o.clientName || "Unnamed"} <span className="font-mono text-xs text-muted-foreground">{o.clientId}</span>
                    </span>
                    <ConfirmAction
                      trigger={
                        <Button size="sm" variant="outline">
                          Delete from Hydra
                        </Button>
                      }
                      title="Delete orphaned client?"
                      description="The client and its tokens are removed from Hydra."
                      confirmLabel="Delete"
                      onConfirm={async () => {
                        try {
                          await deleteOrphan.mutateAsync(o.clientId);
                          toast.success("Orphan deleted");
                          await run();
                        } catch (err) {
                          toast.error(errorMessage(err));
                        }
                      }}
                    />
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {report.staleProvisioning.length > 0 && (
            <Section title="Stalled registrations" description="Marked as failed; open them and save to retry provisioning.">
              <ul className="divide-y">
                {report.staleProvisioning.map((s) => (
                  <li key={s.applicationId} className="py-2.5 text-sm">
                    <Link className="font-medium hover:underline" href={`/applications/${s.applicationId}`}>
                      {s.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {report.unmanagedInHydra.length > 0 && (
            <Section title="Clients not managed by Thermis" description="Present in Hydra but created outside Thermis. Informational only.">
              <ul className="divide-y">
                {report.unmanagedInHydra.map((u) => (
                  <li key={u.clientId} className="py-2.5 text-sm">
                    {u.clientName || "Unnamed"} <span className="font-mono text-xs text-muted-foreground">{u.clientId}</span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </div>
      )}
    </>
  );
}
