"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight, LogIn } from "lucide-react";
import type { SignInOutcome } from "@thermis/shared";
import { EmptyState, ErrorState, LoadingRows, PageHeader, StatusBadge } from "@/components/common/page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate } from "@/lib/format";
import { useSignIns } from "@/lib/queries";

type Tab = "all" | SignInOutcome;
const PAGE_SIZE = 25;
const WINDOWS = [
  { value: "24", label: "Last 24 hours" },
  { value: "72", label: "Last 3 days" },
  { value: "168", label: "Last 7 days" },
];
const BADGE: Record<SignInOutcome, { status: string; label: string }> = {
  success: { status: "SUCCESS", label: "Successful" },
  failure: { status: "FAILURE", label: "Failed" },
  rejected: { status: "DEGRADED", label: "Rejected" },
};

export function SignInsView() {
  const [tab, setTab] = useState<Tab>("all");
  const [hours, setHours] = useState("24");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const list = useSignIns({ outcome: tab, hours, q: q || undefined, page, pageSize: PAGE_SIZE });
  const d = list.data;
  const pages = Math.max(1, Math.ceil((d?.total ?? 0) / PAGE_SIZE));
  const tabs: { key: Tab; label: string; n: number | undefined }[] = [
    { key: "all", label: "All", n: d ? d.counts.success + d.counts.failure + d.counts.rejected : undefined },
    { key: "success", label: "Successful", n: d?.counts.success },
    { key: "failure", label: "Failed", n: d?.counts.failure },
    { key: "rejected", label: "Rejected by policy", n: d?.counts.rejected },
  ];
  return (
    <>
      <PageHeader
        title="Sign-ins"
        back={{ href: "/", label: "Dashboard" }}
        description="Individual sign-in attempts recorded by the login app. Failed means the identity provider or credentials did not validate; rejected means a policy refused the attempt (disabled application, provider not assigned, PKCE ...)."
      />
      <div className="mb-4 flex flex-wrap gap-2" role="tablist" aria-label="Filter by outcome">
        {tabs.map((t) => (
          <Button
            key={t.key}
            role="tab"
            aria-selected={tab === t.key}
            variant={tab === t.key ? "default" : "outline"}
            size="sm"
            onClick={() => {
              setTab(t.key);
              setPage(1);
            }}
          >
            {t.label}
            {t.n !== undefined && <span className="ml-1.5 tabular-nums opacity-80">{t.n}</span>}
          </Button>
        ))}
      </div>
      <div className="mb-4 flex flex-col gap-3 sm:flex-row">
        <Input
          className="sm:max-w-sm"
          placeholder="Search user, reason or client id"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setPage(1);
          }}
          aria-label="Search sign-ins"
        />
        <Select
          value={hours}
          onValueChange={(v) => {
            setHours(v);
            setPage(1);
          }}
        >
          <SelectTrigger className="sm:w-48" aria-label="Time window">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {WINDOWS.map((w) => (
              <SelectItem key={w.value} value={w.value}>
                {w.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {list.isError ? (
        <ErrorState error={list.error} retry={() => list.refetch()} />
      ) : !d ? (
        <LoadingRows />
      ) : d.items.length === 0 ? (
        <EmptyState icon={LogIn} title="No sign-ins found" description="Nothing matches the selected outcome, search and time window." />
      ) : (
        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Result</TableHead>
                <TableHead>User</TableHead>
                <TableHead className="hidden md:table-cell">Application</TableHead>
                <TableHead className="hidden lg:table-cell">Provider</TableHead>
                <TableHead className="hidden md:table-cell">Reason</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.items.map((e) => (
                <TableRow key={e.id}>
                  <TableCell className="whitespace-nowrap text-sm">{formatDate(e.createdAt)}</TableCell>
                  <TableCell>
                    <StatusBadge status={BADGE[e.outcome].status} label={BADGE[e.outcome].label} />
                  </TableCell>
                  <TableCell className="max-w-[16rem] truncate text-sm">{e.subject ?? "—"}</TableCell>
                  <TableCell className="hidden text-sm md:table-cell">
                    {e.applicationName && e.applicationId ? (
                      <Link href={`/applications/${e.applicationId}`} className="hover:underline">
                        {e.applicationName}
                      </Link>
                    ) : (
                      (e.applicationName ?? "—")
                    )}
                    {e.clientId && <div className="font-mono text-xs text-muted-foreground">{e.clientId}</div>}
                  </TableCell>
                  <TableCell className="hidden text-sm lg:table-cell">
                    {e.providerName && e.providerId ? (
                      <Link href={`/identity-providers/${e.providerId}`} className="hover:underline">
                        {e.providerName}
                      </Link>
                    ) : (
                      (e.providerName ?? "—")
                    )}
                  </TableCell>
                  <TableCell className="hidden max-w-[22rem] text-sm text-muted-foreground md:table-cell">{e.reason ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {d && d.total > 0 && (
        <div className="mt-4 flex items-center justify-between text-sm text-muted-foreground">
          <span>{d.total} sign-ins</span>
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
