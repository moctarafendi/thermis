"use client";

import { useState } from "react";
import Link from "next/link";
import { KeyRound } from "lucide-react";
import { GRANT_TYPE_LABELS, type GrantType } from "@thermis/shared";
import { EmptyState, ErrorState, LoadingRows, PageHeader, Section } from "@/components/common/page";
import { HourlyBars } from "@/components/dashboard/hourly-bars";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate, humanize } from "@/lib/format";
import { useTokenUsage } from "@/lib/queries";

const WINDOWS = [
  { value: "24", label: "Last 24 hours" },
  { value: "72", label: "Last 3 days" },
  { value: "168", label: "Last 7 days" },
];

export function TokensView() {
  const [hours, setHours] = useState("24");
  const q = useTokenUsage({ hours });
  const d = q.data;
  return (
    <>
      <PageHeader
        title="Tokens issued"
        back={{ href: "/", label: "Dashboard" }}
        description="Tokens issued by Hydra, counted by the token hook per application and grant type. Individual tokens are never stored, so this is the most detailed view available."
        actions={
          <Select value={hours} onValueChange={setHours}>
            <SelectTrigger className="w-48" aria-label="Time window">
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
        }
      />
      {q.isError ? (
        <ErrorState error={q.error} retry={() => q.refetch()} />
      ) : !d ? (
        <LoadingRows rows={6} />
      ) : (
        <div className="grid gap-6">
          <div className="grid grid-cols-2 gap-4 sm:max-w-md">
            <Card>
              <CardContent className="p-5">
                <div className="text-sm text-muted-foreground">Issued</div>
                <div className="mt-1 text-3xl font-semibold tabular-nums">{d.total}</div>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-5">
                <div className="text-sm text-muted-foreground">Denied by policy</div>
                <div className="mt-1 text-3xl font-semibold tabular-nums">{d.denied}</div>
              </CardContent>
            </Card>
          </div>
          {d.windowHours === 24 && (
            <Section title="Per hour" description="Last 24 hours">
              <HourlyBars
                title="Tokens per hour"
                data={d.series}
                series={[
                  { key: "count", label: "Issued", color: "var(--series-1)" },
                  { key: "denied", label: "Denied", color: "var(--series-2)" },
                ]}
              />
            </Section>
          )}
          <Section title="By application and grant type">
            {d.rows.length === 0 ? (
              <EmptyState icon={KeyRound} title="No tokens issued" description="No token was recorded in the selected time window." />
            ) : (
              <div className="overflow-hidden rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Application</TableHead>
                      <TableHead>Grant type</TableHead>
                      <TableHead className="text-right">Issued</TableHead>
                      <TableHead className="text-right">Denied</TableHead>
                      <TableHead className="hidden md:table-cell">Last activity</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {d.rows.map((r) => (
                      <TableRow key={`${r.clientId}:${r.grantType}`}>
                        <TableCell className="text-sm">
                          {r.applicationName && r.applicationId ? (
                            <Link href={`/applications/${r.applicationId}`} className="font-medium hover:underline">
                              {r.applicationName}
                            </Link>
                          ) : (
                            <span className="font-medium">{r.applicationName ?? "Unknown application"}</span>
                          )}
                          <div className="font-mono text-xs text-muted-foreground">{r.clientId}</div>
                        </TableCell>
                        <TableCell className="text-sm">{GRANT_TYPE_LABELS[r.grantType as GrantType] ?? humanize(r.grantType)}</TableCell>
                        <TableCell className="text-right tabular-nums">{r.count}</TableCell>
                        <TableCell className="text-right tabular-nums">{r.denied}</TableCell>
                        <TableCell className="hidden whitespace-nowrap text-sm text-muted-foreground md:table-cell">
                          {formatDate(r.lastBucket)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </Section>
        </div>
      )}
    </>
  );
}
