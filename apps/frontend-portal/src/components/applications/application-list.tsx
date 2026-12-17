"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { AppWindow, ChevronLeft, ChevronRight, Plus, Search } from "lucide-react";
import { APPLICATION_TYPE_LABELS, APPLICATION_TYPES, ENVIRONMENTS, GRANT_TYPE_LABELS, type GrantType } from "@thermis/shared";
import { Can } from "@/components/layout/auth-context";
import { EmptyState, ErrorState, LoadingRows, PageHeader, StatusBadge } from "@/components/common/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate, humanize } from "@/lib/format";
import { useApplications } from "@/lib/queries";

const ALL = "__all";

export function ApplicationList() {
  const router = useRouter();
  const sp = useSearchParams();
  const [q, setQ] = useState(sp.get("q") ?? "");
  const params = {
    q: sp.get("q") ?? undefined,
    type: sp.get("type") ?? undefined,
    status: sp.get("status") ?? undefined,
    environment: sp.get("environment") ?? undefined,
    page: Number(sp.get("page") ?? 1),
    pageSize: 20,
  };
  const list = useApplications(params);

  const update = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === "" || v === ALL) next.delete(k);
      else next.set(k, v);
    }
    if (!("page" in patch)) next.delete("page");
    router.replace(`/applications${next.size ? `?${next}` : ""}`);
  };

  useEffect(() => {
    const t = setTimeout(() => {
      if ((sp.get("q") ?? "") !== q) update({ q });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / params.pageSize));

  return (
    <>
      <PageHeader
        title="Applications"
        description="OAuth 2.0 / OpenID Connect clients registered in Ory Hydra."
        actions={
          <Can perm="applications:write">
            <Button asChild>
              <Link href="/applications/new">
                <Plus className="size-4" /> Register application
              </Link>
            </Button>
          </Can>
        }
      />
      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center">
        <div className="relative lg:max-w-sm lg:flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            className="pl-9"
            placeholder="Search applications"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search applications"
          />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:flex">
          <Select value={params.type ?? ALL} onValueChange={(v) => update({ type: v })}>
            <SelectTrigger className="lg:w-52" aria-label="Filter by type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All types</SelectItem>
              {APPLICATION_TYPES.map((t) => (
                <SelectItem key={t} value={t}>
                  {APPLICATION_TYPE_LABELS[t]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={params.status ?? ALL} onValueChange={(v) => update({ status: v })}>
            <SelectTrigger className="lg:w-40" aria-label="Filter by status">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All statuses</SelectItem>
              {["ACTIVE", "DISABLED", "FAILED", "PROVISIONING"].map((s) => (
                <SelectItem key={s} value={s}>
                  {humanize(s.toLowerCase())}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={params.environment ?? ALL} onValueChange={(v) => update({ environment: v })}>
            <SelectTrigger className="lg:w-44" aria-label="Filter by environment">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All environments</SelectItem>
              {ENVIRONMENTS.map((e) => (
                <SelectItem key={e} value={e}>
                  {humanize(e.toLowerCase())}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {list.isError ? (
        <ErrorState error={list.error} retry={() => list.refetch()} />
      ) : !list.data ? (
        <LoadingRows />
      ) : list.data.items.length === 0 ? (
        <EmptyState
          icon={AppWindow}
          title={params.q || params.type || params.status || params.environment ? "No matching applications" : "No applications yet"}
          description="Register an application to create its OAuth client in Hydra."
          action={
            <Can perm="applications:write">
              <Button asChild variant="outline">
                <Link href="/applications/new">Register application</Link>
              </Button>
            </Can>
          }
        />
      ) : (
        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Application</TableHead>
                <TableHead>Client ID</TableHead>
                <TableHead>Type</TableHead>
                <TableHead className="hidden xl:table-cell">Grant types</TableHead>
                <TableHead className="hidden lg:table-cell">Identity providers</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="hidden md:table-cell">Created</TableHead>
                <TableHead className="hidden xl:table-cell">Updated</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.data.items.map((a) => (
                <TableRow key={a.id} className="cursor-pointer" onClick={() => router.push(`/applications/${a.id}`)}>
                  <TableCell>
                    <Link href={`/applications/${a.id}`} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
                      {a.name}
                    </Link>
                    <div className="text-xs text-muted-foreground">
                      {a.businessDomain} · {humanize(a.environment.toLowerCase())}
                    </div>
                  </TableCell>
                  <TableCell className="max-w-40 truncate font-mono text-xs" title={a.clientId ?? ""}>
                    {a.clientId ?? "—"}
                  </TableCell>
                  <TableCell className="text-sm">{APPLICATION_TYPE_LABELS[a.type]}</TableCell>
                  <TableCell className="hidden xl:table-cell">
                    <div className="flex flex-wrap gap-1">
                      {a.grantTypes.map((g) => (
                        <Badge key={g} variant="secondary" className="font-normal">
                          {GRANT_TYPE_LABELS[g as GrantType] ?? g}
                        </Badge>
                      ))}
                    </div>
                  </TableCell>
                  <TableCell className="hidden text-sm lg:table-cell">{a.identityProviders.map((p) => p.name).join(", ") || "—"}</TableCell>
                  <TableCell>
                    <StatusBadge status={a.status} />
                  </TableCell>
                  <TableCell className="hidden text-sm text-muted-foreground md:table-cell">{formatDate(a.createdAt, false)}</TableCell>
                  <TableCell className="hidden text-sm text-muted-foreground xl:table-cell">{formatDate(a.updatedAt, false)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {list.data && total > 0 && (
        <div className="mt-4 flex items-center justify-between text-sm text-muted-foreground">
          <span>
            {total} application{total === 1 ? "" : "s"}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={params.page <= 1} onClick={() => update({ page: String(params.page - 1) })}>
              <ChevronLeft className="size-4" /> Previous
            </Button>
            <span>
              Page {params.page} of {pages}
            </span>
            <Button variant="outline" size="sm" disabled={params.page >= pages} onClick={() => update({ page: String(params.page + 1) })}>
              Next <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
