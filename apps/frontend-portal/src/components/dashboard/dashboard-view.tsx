"use client";

import Link from "next/link";
import { AlertCircle, AppWindow, CheckCircle2, Fingerprint, HelpCircle, KeyRound, TriangleAlert, XCircle } from "lucide-react";
import {
  APPLICATION_TYPE_LABELS,
  GRANT_TYPE_LABELS,
  PROVIDER_TYPE_LABELS,
  type ApplicationType,
  type GrantType,
  type HealthStatus,
} from "@thermis/shared";
import { ErrorState, LoadingRows, PageHeader, Section, StatusBadge } from "@/components/common/page";
import { HourlyBars } from "@/components/dashboard/hourly-bars";
import { Card, CardContent } from "@/components/ui/card";
import { formatDate, humanize, relativeTime } from "@/lib/format";
import { useDashboard } from "@/lib/queries";

function Stat({
  label,
  value,
  sub,
  href,
  icon: Icon,
}: {
  label: string;
  value: number | string;
  sub?: string;
  href?: string;
  icon: typeof AppWindow;
}) {
  const body = (
    <Card className="h-full transition-colors hover:border-foreground/20">
      <CardContent className="flex items-start justify-between gap-3 p-5">
        <div>
          <div className="text-sm text-muted-foreground">{label}</div>
          <div className="mt-1 text-3xl font-semibold tabular-nums tracking-tight">{value}</div>
          {sub && <div className="mt-1 text-xs text-muted-foreground">{sub}</div>}
        </div>
        <Icon className="size-5 text-muted-foreground" aria-hidden />
      </CardContent>
    </Card>
  );
  return href ? <Link href={href}>{body}</Link> : body;
}

const HEALTH_ICON: Record<HealthStatus, typeof CheckCircle2> = {
  HEALTHY: CheckCircle2,
  DEGRADED: TriangleAlert,
  UNHEALTHY: XCircle,
  UNKNOWN: HelpCircle,
};

export function DashboardView() {
  const q = useDashboard();
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  const d = q.data;
  return (
    <>
      <PageHeader title="Dashboard" description="Health and activity of the identity platform over the last 24 hours." />
      {!d ? (
        <LoadingRows rows={6} />
      ) : (
        <div className="grid gap-6">
          {!d.hydra.reachable && (
            <div
              className="flex items-center gap-2 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
              role="alert"
            >
              <AlertCircle className="size-4" /> Ory Hydra is unreachable. Sign-ins and token issuance are affected.
            </div>
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Stat
              label="Registered applications"
              value={d.applications.total}
              sub={`${d.applications.active} active · ${d.applications.disabled} disabled${d.applications.failed ? ` · ${d.applications.failed} need attention` : ""}`}
              href="/applications"
              icon={AppWindow}
            />
            <Stat
              label="Identity providers"
              value={d.identityProviders.total}
              sub={`${d.identityProviders.active} active`}
              href="/identity-providers"
              icon={Fingerprint}
            />
            <Stat
              label="Sign-ins (24h)"
              value={d.authentication.last24h.success}
              sub={`${d.authentication.last24h.failure} failed · ${d.authentication.last24h.rejected} rejected by policy`}
              href="/sign-ins"
              icon={CheckCircle2}
            />
            <Stat
              label="Tokens issued (24h)"
              value={d.tokens.last24h}
              sub={`${d.tokens.denied24h} denied by policy`}
              href="/tokens"
              icon={KeyRound}
            />
          </div>

          <div className="grid gap-6 xl:grid-cols-2">
            <Section
              title="Sign-in activity"
              description="Hourly, last 24 hours"
              actions={
                <Link className="text-sm text-primary hover:underline" href="/sign-ins">
                  View details
                </Link>
              }
            >
              <HourlyBars
                title="Sign-ins per hour"
                data={d.authentication.series}
                series={[
                  { key: "success", label: "Successful", color: "var(--series-1)" },
                  { key: "failure", label: "Failed or rejected", color: "var(--series-2)" },
                ]}
              />
            </Section>
            <Section
              title="Token issuance"
              description="Tokens issued by Hydra per hour (recorded by the token hook)"
              actions={
                <Link className="text-sm text-primary hover:underline" href="/tokens">
                  View details
                </Link>
              }
            >
              <HourlyBars
                title="Tokens issued per hour"
                data={d.tokens.series}
                series={[{ key: "count", label: "Tokens issued", color: "var(--series-1)" }]}
              />
              {Object.keys(d.tokens.byGrantType).length > 0 && (
                <dl className="mt-4 flex flex-wrap gap-x-6 gap-y-1 text-sm">
                  {Object.entries(d.tokens.byGrantType).map(([g, n]) => (
                    <div key={g} className="flex gap-2">
                      <dt className="text-muted-foreground">{GRANT_TYPE_LABELS[g as GrantType] ?? humanize(g)}</dt>
                      <dd className="font-medium tabular-nums">{n}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </Section>
          </div>

          <div className="grid gap-6 xl:grid-cols-[1fr_1.4fr]">
            <Section
              title="Provider connection health"
              actions={
                <Link className="text-sm text-primary hover:underline" href="/identity-providers">
                  Manage
                </Link>
              }
            >
              {d.providerHealth.length === 0 ? (
                <p className="text-sm text-muted-foreground">No identity providers configured.</p>
              ) : (
                <ul className="divide-y">
                  {d.providerHealth.map((p) => {
                    const Icon = HEALTH_ICON[p.status];
                    return (
                      <li key={p.id} className="flex items-center justify-between gap-3 py-2.5">
                        <Link href={`/identity-providers/${p.id}`} className="min-w-0 hover:underline">
                          <div className="truncate text-sm font-medium">{p.name}</div>
                          <div className="text-xs text-muted-foreground">
                            {PROVIDER_TYPE_LABELS[p.type]} · checked {relativeTime(p.lastHealthCheckAt)}
                          </div>
                        </Link>
                        <span className="inline-flex items-center gap-1.5">
                          <Icon className="size-4 text-muted-foreground" aria-hidden />
                          <StatusBadge status={p.status} />
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Section>
            <Section
              title="Recent administrative activity"
              actions={
                <Link className="text-sm text-primary hover:underline" href="/audit">
                  View all
                </Link>
              }
            >
              <ul className="divide-y">
                {d.recentActivity.map((a) => (
                  <li key={a.id} className="flex items-start justify-between gap-3 py-2.5 text-sm">
                    <div className="min-w-0">
                      <div className="truncate">
                        <span className="font-medium">{humanize(a.action)}</span>
                        {a.targetName && <span className="text-muted-foreground"> · {a.targetName}</span>}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {a.actorEmail ?? a.actorType.toLowerCase()} · {formatDate(a.createdAt)}
                      </div>
                    </div>
                    {a.outcome === "FAILURE" && <StatusBadge status="FAILURE" />}
                  </li>
                ))}
              </ul>
            </Section>
          </div>

          <Section title="Applications by type">
            <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              {(Object.keys(APPLICATION_TYPE_LABELS) as ApplicationType[]).map((t) => (
                <div key={t}>
                  <dt className="text-xs text-muted-foreground">{APPLICATION_TYPE_LABELS[t]}</dt>
                  <dd className="text-xl font-semibold tabular-nums">{d.applications.byType[t] ?? 0}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-4 text-xs text-muted-foreground">
              Hydra {d.hydra.version ?? "unknown"} · issuer <span className="font-mono">{d.hydra.issuer ?? "unreachable"}</span>
            </p>
          </Section>
        </div>
      )}
    </>
  );
}
