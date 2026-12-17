"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { Fingerprint, Loader2, Plus, Radar, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { PROVIDER_TYPE_LABELS, type IdentityProviderDetail, type IdentityProviderInput, type ProviderHealthResult } from "@thermis/shared";
import { ConfirmAction } from "@/components/common/confirm";
import { EmptyState, ErrorState, KeyValue, LoadingRows, PageHeader, Section, StatusBadge } from "@/components/common/page";
import { Can, useAuth } from "@/components/layout/auth-context";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { errorMessage } from "@/lib/api";
import { formatDate, relativeTime } from "@/lib/format";
import { useCreateProvider, useDeleteProvider, useTestProvider, useUpdateProvider } from "@/lib/mutations/identity-providers";
import { useProvider, useProviderHistory, useProviders } from "@/lib/queries";
import { blankProvider } from "@/lib/provider-rules";
import { CheckList } from "./form/check-list";
import { ProviderForm } from "./provider-form";

export function ProviderList() {
  const router = useRouter();
  const q = useProviders();
  return (
    <>
      <PageHeader
        title="Identity providers"
        description="Upstream identity providers the Thermis login app federates with. Hydra issues the final tokens."
        actions={
          <Can perm="identity-providers:write">
            <Button asChild>
              <Link href="/identity-providers/new">
                <Plus className="size-4" /> Add provider
              </Link>
            </Button>
          </Can>
        }
      />
      {q.isError ? (
        <ErrorState error={q.error} retry={() => q.refetch()} />
      ) : !q.data ? (
        <LoadingRows />
      ) : q.data.length === 0 ? (
        <EmptyState
          icon={Fingerprint}
          title="No identity providers"
          description="Add Microsoft Entra ID, Azure AD B2C, Entra External ID or any OpenID Connect provider."
        />
      ) : (
        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Provider</TableHead>
                <TableHead>Type</TableHead>
                <TableHead className="hidden lg:table-cell">Issuer</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Health</TableHead>
                <TableHead className="hidden md:table-cell">Applications</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {q.data.map((p) => (
                <TableRow key={p.id} className="cursor-pointer" onClick={() => router.push(`/identity-providers/${p.id}`)}>
                  <TableCell>
                    <Link href={`/identity-providers/${p.id}`} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
                      {p.name}
                    </Link>
                    <div className="text-xs text-muted-foreground">{p.tenant || p.slug}</div>
                  </TableCell>
                  <TableCell className="text-sm">{PROVIDER_TYPE_LABELS[p.type]}</TableCell>
                  <TableCell className="hidden max-w-64 truncate font-mono text-xs lg:table-cell" title={p.issuer ?? ""}>
                    {p.issuer ?? "—"}
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={p.status} />
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col items-start gap-0.5">
                      <StatusBadge status={p.healthStatus} />
                      <span className="text-xs text-muted-foreground">
                        {p.lastHealthCheckAt ? relativeTime(p.lastHealthCheckAt) : "never tested"}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell className="hidden text-sm md:table-cell">{p.applicationCount}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}

export function NewProvider() {
  const router = useRouter();
  const create = useCreateProvider();
  return (
    <>
      <PageHeader
        title="Add identity provider"
        back={{ href: "/identity-providers", label: "Identity providers" }}
        description="Discovery metadata is fetched through an SSRF-protected client and validated before anything is stored."
      />
      <ProviderForm
        mode="create"
        initial={blankProvider("ENTRA_ID")}
        submitLabel="Create provider"
        onSubmit={async (values) => {
          const created = await create.mutateAsync(values);
          toast.success(`${created.name} created`);
          router.push(`/identity-providers/${created.id}`);
        }}
      />
    </>
  );
}

function toProviderInput(p: IdentityProviderDetail): IdentityProviderInput {
  const common = {
    name: p.name,
    slug: p.slug,
    description: p.description,
    tenant: p.tenant,
    status: p.status,
    loginButtonLabel: p.loginButtonLabel,
    displayOrder: p.displayOrder,
    trustEmail: p.trustEmail,
    userLookupEnabled: p.userLookupEnabled,
    passwordResetUrl: p.passwordResetUrl,
    changePasswordUrl: p.changePasswordUrl,
    claimMappings: p.claimMappings as IdentityProviderInput["claimMappings"],
  };
  const rp = p.oidc ? { clientId: p.oidc.clientId, scopes: p.oidc.scopes } : { clientId: "", scopes: ["openid"] };
  switch (p.type) {
    case "ENTRA_ID":
      return {
        type: p.type,
        ...common,
        ...rp,
        tenantId: p.entraId!.tenantId,
        tenancy: p.entraId!.tenancy,
        allowedTenantIds: p.entraId!.allowedTenantIds,
        cloudInstance: p.entraId!.cloudInstance as never,
      };
    case "AZURE_AD_B2C":
      return {
        type: p.type,
        ...common,
        ...rp,
        tenantName: p.azureB2c!.tenantName,
        tenantId: p.azureB2c!.tenantId,
        policy: p.azureB2c!.policy,
        customDomain: p.azureB2c!.customDomain,
      };
    case "ENTRA_EXTERNAL_ID":
      return {
        type: p.type,
        ...common,
        ...rp,
        tenantSubdomain: p.externalId!.tenantSubdomain,
        tenantId: p.externalId!.tenantId,
        customDomain: p.externalId!.customDomain,
      };
    case "GENERIC_OIDC":
      return {
        type: p.type,
        ...common,
        ...rp,
        mode: p.oidc?.discoveryUrl ? "discovery" : "manual",
        discoveryUrl: p.oidc?.discoveryUrl ?? "",
        issuer: p.oidc?.issuer ?? "",
        tokenEndpointAuthMethod: (p.oidc?.tokenEndpointAuthMethod ?? "client_secret_post") as "client_secret_post",
        usePkce: p.oidc?.usePkce ?? true,
        responseType: "code",
        authorizationEndpoint: p.oidc?.authorizationEndpoint ?? "",
        tokenEndpoint: p.oidc?.tokenEndpoint ?? "",
        userinfoEndpoint: p.oidc?.userinfoEndpoint ?? "",
        jwksUri: p.oidc?.jwksUri ?? "",
        endSessionEndpoint: p.oidc?.endSessionEndpoint ?? "",
      };
    case "LOCAL":
      return { type: p.type, ...common };
  }
}

export function ProviderDetailView() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { can } = useAuth();
  const q = useProvider(id);
  const history = useProviderHistory(id);
  const update = useUpdateProvider(id);
  const testConnection = useTestProvider(id);
  const remove = useDeleteProvider(id);
  const [testing, setTesting] = useState(false);
  const [last, setLast] = useState<ProviderHealthResult | null>(null);
  const [formKey, setFormKey] = useState(0);

  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <LoadingRows rows={8} />;
  const p = q.data;
  const authority = p.entraId?.authority ?? p.azureB2c?.authority ?? p.externalId?.authority ?? p.oidc?.issuer ?? null;

  return (
    <>
      <PageHeader
        back={{ href: "/identity-providers", label: "Identity providers" }}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {p.name} <StatusBadge status={p.status} /> <StatusBadge status={p.healthStatus} />
          </span>
        }
        description={`${PROVIDER_TYPE_LABELS[p.type]}${p.tenant ? ` · ${p.tenant}` : ""}`}
        actions={
          <>
            <Button
              variant="outline"
              disabled={testing}
              onClick={async () => {
                setTesting(true);
                try {
                  setLast(await testConnection.mutateAsync());
                } catch (err) {
                  toast.error(errorMessage(err));
                } finally {
                  setTesting(false);
                }
              }}
            >
              {testing ? <Loader2 className="size-4 animate-spin" /> : <Radar className="size-4" />} Test connection
            </Button>
            <Can perm="identity-providers:write">
              <ConfirmAction
                trigger={
                  <Button variant="outline" size="icon" aria-label="Delete provider">
                    <Trash2 className="size-4" />
                  </Button>
                }
                title="Delete identity provider?"
                description={
                  <p>
                    Users can no longer sign in with <strong>{p.name}</strong>. Federated identities linked to it are removed. Providers
                    assigned to applications cannot be deleted.
                  </p>
                }
                confirmLabel="Delete provider"
                typeToConfirm={p.name}
                onConfirm={async () => {
                  try {
                    await remove.mutateAsync();
                    toast.success("Provider deleted");
                    router.push("/identity-providers");
                  } catch (err) {
                    toast.error(errorMessage(err));
                  }
                }}
              />
            </Can>
          </>
        }
      />
      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="configuration">Configuration</TabsTrigger>
          <TabsTrigger value="health">Health checks</TabsTrigger>
          <TabsTrigger value="history">History</TabsTrigger>
        </TabsList>
        <TabsContent value="overview" className="mt-6 grid gap-6 xl:grid-cols-2">
          <Section title="Connection">
            <KeyValue
              items={[
                ...(authority ? [{ label: "Authority", value: authority, copy: authority, mono: true }] : []),
                ...(p.oidc
                  ? [
                      { label: "Issuer", value: p.oidc.issuer, copy: p.oidc.issuer, mono: true },
                      { label: "Discovery URL", value: p.oidc.discoveryUrl ?? "Manual configuration", mono: true },
                      { label: "Client ID", value: p.oidc.clientId, copy: p.oidc.clientId, mono: true },
                      { label: "Client secret", value: p.oidc.hasClientSecret ? "Stored (encrypted)" : "None" },
                      { label: "Scopes", value: p.oidc.scopes.join(" "), mono: true },
                      { label: "Metadata refreshed", value: formatDate(p.oidc.metadataFetchedAt) },
                    ]
                  : [{ label: "Store", value: "Built-in local accounts (see Administrators → Local accounts)" }]),
                ...(p.entraId
                  ? [
                      {
                        label: "Tenancy",
                        value:
                          p.entraId.tenancy === "MULTI_TENANT"
                            ? `Multi-tenant (${p.entraId.allowedTenantIds.length} allowed)`
                            : "Single tenant",
                      },
                    ]
                  : []),
                ...(p.azureB2c ? [{ label: "Policy / user flow", value: p.azureB2c.policy, mono: true }] : []),
                ...(p.oidc ? [{ label: "Callback URL", value: p.callbackUrl, copy: p.callbackUrl, mono: true }] : []),
              ]}
            />
            {p.oidc && (
              <p className="mt-4 text-xs text-muted-foreground">
                Register the callback URL as a redirect URI in the upstream application registration.
              </p>
            )}
          </Section>
          <div className="grid content-start gap-6">
            {p.oidc && (
              <Section title="Endpoints">
                <KeyValue
                  items={[
                    { label: "Authorization", value: p.oidc.authorizationEndpoint, mono: true },
                    { label: "Token", value: p.oidc.tokenEndpoint, mono: true },
                    { label: "UserInfo", value: p.oidc.userinfoEndpoint ?? "—", mono: true },
                    { label: "JWKS", value: p.oidc.jwksUri, mono: true },
                    { label: "End session", value: p.oidc.endSessionEndpoint ?? "—", mono: true },
                  ]}
                />
              </Section>
            )}
            <Section title="Applications using this provider">
              {p.applications.length === 0 ? (
                <p className="text-sm text-muted-foreground">Not assigned to any application.</p>
              ) : (
                <ul className="grid gap-1.5">
                  {p.applications.map((a) => (
                    <li key={a.id}>
                      <Link className="text-sm text-primary hover:underline" href={`/applications/${a.id}`}>
                        {a.name}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          </div>
        </TabsContent>
        <TabsContent value="configuration" className="mt-6">
          {can("identity-providers:write") ? (
            <ProviderForm
              key={`${formKey}-${p.version}`}
              mode="edit"
              initial={toProviderInput(p)}
              hasStoredSecret={p.oidc?.hasClientSecret}
              callbackUrl={p.oidc ? p.callbackUrl : undefined}
              submitLabel="Save changes"
              onSubmit={async (values) => {
                await update.mutateAsync({ version: p.version, provider: values });
                setFormKey((k) => k + 1);
                toast.success("Provider updated");
              }}
            />
          ) : (
            <p className="text-sm text-muted-foreground">You have read-only access to identity providers.</p>
          )}
        </TabsContent>
        <TabsContent value="health" className="mt-6 grid gap-6">
          {last && (
            <Section
              title={`Latest test: ${last.status.toLowerCase()}`}
              description={`${formatDate(last.checkedAt)} · ${last.durationMs} ms`}
            >
              <CheckList checks={last.checks} />
            </Section>
          )}
          <Section title="Recent checks" description="Discovery, issuer, TLS, JWKS, client credentials and scopes.">
            {p.recentChecks.length === 0 ? (
              <p className="text-sm text-muted-foreground">No checks yet. Run “Test connection”.</p>
            ) : (
              <ul className="divide-y">
                {p.recentChecks.map((h) => (
                  <li key={h.id} className="py-3">
                    <details>
                      <summary className="flex cursor-pointer items-center justify-between gap-3 text-sm">
                        <span>
                          {formatDate(h.checkedAt)} · {h.durationMs} ms
                        </span>
                        <StatusBadge status={h.status} />
                      </summary>
                      <div className="mt-3">
                        <CheckList checks={h.checks} />
                      </div>
                    </details>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </TabsContent>
        <TabsContent value="history" className="mt-6">
          <Section title="Configuration history">
            <ul className="divide-y">
              {(history.data ?? []).map((h) => (
                <li key={h.id} className="py-2.5 text-sm">
                  <span className="font-medium">
                    Version {h.version}: {h.changeSummary}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {h.changedByEmail ?? "system"} · {formatDate(h.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          </Section>
        </TabsContent>
      </Tabs>
    </>
  );
}
