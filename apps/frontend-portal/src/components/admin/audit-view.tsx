"use client";

import { Fragment, useState } from "react";
import { ChevronLeft, ChevronRight, FileClock } from "lucide-react";
import { EmptyState, ErrorState, LoadingRows, PageHeader, StatusBadge } from "@/components/common/page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate, humanize } from "@/lib/format";
import { useAuditActions, useAuditLogs } from "@/lib/queries";

const ALL = "__all";

export function AuditView() {
  const [q, setQ] = useState("");
  const [action, setAction] = useState<string>(ALL);
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const actions = useAuditActions();
  const logs = useAuditLogs({ q: q || undefined, action: action === ALL ? undefined : action, page, pageSize: 25 });
  const pages = Math.max(1, Math.ceil((logs.data?.total ?? 0) / 25));
  return (
    <>
      <PageHeader
        title="Audit logs"
        description="Immutable record of administrative actions and their outcome. Secrets are redacted before they are written."
      />
      <div className="mb-4 flex flex-col gap-3 sm:flex-row">
        <Input
          className="sm:max-w-sm"
          placeholder="Search actor, target or action"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setPage(1);
          }}
          aria-label="Search audit logs"
        />
        <Select
          value={action}
          onValueChange={(v) => {
            setAction(v);
            setPage(1);
          }}
        >
          <SelectTrigger className="sm:w-72" aria-label="Filter by action">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All actions</SelectItem>
            {(actions.data ?? []).map((a) => (
              <SelectItem key={a} value={a}>
                {humanize(a)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {logs.isError ? (
        <ErrorState error={logs.error} retry={() => logs.refetch()} />
      ) : !logs.data ? (
        <LoadingRows />
      ) : logs.data.items.length === 0 ? (
        <EmptyState icon={FileClock} title="No audit events" />
      ) : (
        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Actor</TableHead>
                <TableHead>Action</TableHead>
                <TableHead className="hidden md:table-cell">Target</TableHead>
                <TableHead>Outcome</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {logs.data.items.map((a) => (
                <Fragment key={a.id}>
                  <TableRow className="cursor-pointer" onClick={() => setOpen(open === a.id ? null : a.id)} aria-expanded={open === a.id}>
                    <TableCell className="whitespace-nowrap text-sm">{formatDate(a.createdAt)}</TableCell>
                    <TableCell className="text-sm">
                      {a.actorEmail ?? a.actorType.toLowerCase()}
                      <div className="text-xs text-muted-foreground">{a.ipAddress ?? ""}</div>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{a.action}</TableCell>
                    <TableCell className="hidden text-sm md:table-cell">
                      {a.targetName ?? a.targetId ?? "—"}
                      <div className="text-xs text-muted-foreground">{a.targetType}</div>
                    </TableCell>
                    <TableCell>
                      <StatusBadge status={a.outcome} />
                    </TableCell>
                  </TableRow>
                  {open === a.id && (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={5}>
                        <div className="grid gap-2 text-xs">
                          <div className="text-muted-foreground">
                            Request ID <span className="font-mono">{a.requestId ?? "—"}</span>
                          </div>
                          <pre className="max-h-80 overflow-auto rounded-md bg-muted p-3">{JSON.stringify(a.details ?? {}, null, 2)}</pre>
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {logs.data && logs.data.total > 0 && (
        <div className="mt-4 flex items-center justify-between text-sm text-muted-foreground">
          <span>{logs.data.total} events</span>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
              <ChevronLeft className="size-4" /> Previous
            </Button>
            <span>
              Page {page} of {pages}
            </span>
            <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>
              Next <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
