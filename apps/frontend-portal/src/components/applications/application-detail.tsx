"use client";

import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { AlertTriangle, History, KeyRound, Loader2, MoreHorizontal, Power, PowerOff, RefreshCw, Save, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  APPLICATION_TYPE_LABELS,
  AUTH_METHOD_LABELS,
  applicationInputSchema,
  type ApplicationDetail,
  type ApplicationInput,
} from "@thermis/shared";
import { Can, useAuth } from "@/components/layout/auth-context";
import { ConfirmAction } from "@/components/common/confirm";
import { ErrorState, KeyValue, LoadingRows, PageHeader, Section, StatusBadge } from "@/components/common/page";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { ApiError, errorMessage } from "@/lib/api";
import { splitSaveResult } from "@/lib/application-rules";
import {
  useDeleteApplication,
  useDisableApplication,
  useEnableApplication,
  useRotateClientSecret,
  useUpdateApplication,
  useUpdateApplicationPermissions,
} from "@/lib/mutations/applications";
import { formatDate, formatDuration, humanize } from "@/lib/format";
import { useApiResources, useApplication, useApplicationActivity, useApplicationHistory } from "@/lib/queries";
import { applyServerErrors, GeneralSection, OAuthSection, ProvidersSection, TokenSection, type AppForm } from "./application-form";
import { EndpointList, SecretOnce } from "./credentials-panel";
import { SamlIdpInfo, SamlSection, SamlSpSummary } from "./saml-section";

const TABS = [
  ["overview", "Overview"],
  ["oauth", "OAuth configuration"],
  ["redirects", "Redirect URIs"],
  ["scopes", "Scopes & permissions"],
  ["providers", "Identity providers"],
  ["tokens", "Token configuration"],
  ["credentials", "Credentials"],
  ["activity", "Activity logs"],
] as const;
// SAML applications: the bridge's OAuth client is managed by Thermis, so its OAuth, redirect, scope,
// token and credential tabs are replaced by the SAML configuration.
const SAML_TABS = [
  ["overview", "Overview"],
  ["saml", "SAML configuration"],
  ["providers", "Identity providers"],
  ["activity", "Activity logs"],
] as const;

export function toInput(d: ApplicationDetail): ApplicationInput {
  return {
    general: { ...d.general },
    oauth: {
      tokenEndpointAuthMethod: d.oauth.tokenEndpointAuthMethod,
      ...(d.oauth.tokenEndpointAuthSigningAlg ? { tokenEndpointAuthSigningAlg: d.oauth.tokenEndpointAuthSigningAlg as "RS256" } : {}),
      jwksUri: d.oauth.jwksUri,
      ...(d.oauth.jwks ? { jwks: d.oauth.jwks as never } : {}),
      grantTypes: d.oauth.grantTypes,
      redirectUris: d.oauth.redirectUris,
      postLogoutRedirectUris: d.oauth.postLogoutRedirectUris,
      allowedCorsOrigins: d.oauth.allowedCorsOrigins,
      scopes: d.oauth.scopes,
      audiences: d.oauth.audiences,
      requireConsent: d.oauth.requireConsent,
      requirePkce: d.oauth.requirePkce,
    },
    identityProviders: {
      providerIds: d.identityProviders.providerIds,
      ...(d.identityProviders.defaultProviderId ? { defaultProviderId: d.identityProviders.defaultProviderId } : {}),
      ...(d.identityProviders.unknownDomainProviderId ? { unknownDomainProviderId: d.identityProviders.unknownDomainProviderId } : {}),
    },
    token: {
      ...(d.token.tokenPolicyId ? { tokenPolicyId: d.token.tokenPolicyId } : {}),
      ...(d.token.accessTokenTtl !== undefined ? { accessTokenTtl: d.token.accessTokenTtl } : {}),
      ...(d.token.idTokenTtl !== undefined ? { idTokenTtl: d.token.idTokenTtl } : {}),
      ...(d.token.refreshTokenTtl !== undefined ? { refreshTokenTtl: d.token.refreshTokenTtl } : {}),
      ...(d.token.issueRefreshToken !== undefined ? { issueRefreshToken: d.token.issueRefreshToken } : {}),
      accessTokenStrategy: d.token.accessTokenStrategy,
      claims: d.token.claims,
    },
    ...(d.saml
      ? {
          saml: {
            metadataXml: d.saml.metadataXml,
            nameIdFormat: d.saml.nameIdFormat,
            attributes: d.saml.attributes,
            requireSignedAuthnRequests: d.saml.requireSignedAuthnRequests,
            signResponse: d.saml.signResponse,
          },
        }
      : {}),
  };
}

function EditableTab({
  form,
  saving,
  onSave,
  children,
  canEdit,
}: {
  form: AppForm;
  saving: boolean;
  onSave: () => void;
  children: React.ReactNode;
  canEdit: boolean;
}) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
      noValidate
    >
      <fieldset disabled={!canEdit || saving} className="grid gap-6">
        {children}
      </fieldset>
      {canEdit && (
        <div className="mt-6 flex items-center justify-end gap-2 border-t pt-4">
          {form.formState.isDirty && <span className="mr-auto text-xs text-muted-foreground">Unsaved changes</span>}
          <Button type="button" variant="ghost" disabled={!form.formState.isDirty || saving} onClick={() => form.reset()}>
            Discard
          </Button>
          <Button type="submit" disabled={!form.formState.isDirty || saving}>
            {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />} Save changes
          </Button>
        </div>
      )}
    </form>
  );
}

export function ApplicationDetailView() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const sp = useSearchParams();
  const { can } = useAuth();
  const q = useApplication(id);
  const update = useUpdateApplication(id);
  const disable = useDisableApplication(id);
  const enable = useEnableApplication(id);
  const rotate = useRotateClientSecret(id);
  const remove = useDeleteApplication(id);
  const [tab, setTab] = useState<string>(sp.get("tab") ?? "overview");
  const [saving, setSaving] = useState(false);
  const [issued, setIssued] = useState<{ clientId: string; clientSecret: string | null } | null>(null);
  const [disableReason, setDisableReason] = useState("");
  const form = useForm<ApplicationInput>({ resolver: zodResolver(applicationInputSchema) as never });

  useEffect(() => {
    if (q.data && !form.formState.isDirty) form.reset(toInput(q.data));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data]);

  const save = form.handleSubmit(
    async (values) => {
      if (!q.data) return;
      setSaving(true);
      try {
        const { application, issued } = splitSaveResult(await update.mutateAsync({ values, version: q.data.version }));
        if (issued) setIssued(issued);
        form.reset(toInput(application));
        toast.success("Changes saved to Hydra");
      } catch (err) {
        if (err instanceof ApiError && err.code === "VERSION_CONFLICT") {
          toast.error("Someone else changed this application. Reloaded the latest version.");
          form.reset(toInput((await q.refetch()).data!));
        } else {
          if (err instanceof ApiError) applyServerErrors(form, err.details);
          toast.error(errorMessage(err));
        }
      } finally {
        setSaving(false);
      }
    },
    () => toast.error("Fix the highlighted fields before saving"),
  );

  const action = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast.success(ok);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <LoadingRows rows={8} />;
  const d = q.data;
  const canEdit = can("applications:write");
  const secretClient =
    d.oauth.tokenEndpointAuthMethod === "client_secret_basic" || d.oauth.tokenEndpointAuthMethod === "client_secret_post";
  const isSaml = d.general.type === "SAML";
  const tabs = isSaml ? SAML_TABS : TABS;

  return (
    <>
      <PageHeader
        back={{ href: "/applications", label: "Applications" }}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {d.general.name} <StatusBadge status={d.status} />
          </span>
        }
        description={`${APPLICATION_TYPE_LABELS[d.general.type]} · ${d.general.businessDomain} · ${humanize(d.general.environment.toLowerCase())}`}
        actions={
          <>
            <Can perm="applications:write">
              {d.status === "ACTIVE" && (
                <ConfirmAction
                  trigger={
                    <Button variant="outline">
                      <PowerOff className="size-4" /> Disable
                    </Button>
                  }
                  title={`Disable ${d.general.name}?`}
                  description={
                    <>
                      <p>
                        Sign-ins are refused, Hydra&apos;s token hook denies every grant (including refresh and client credentials), and
                        existing access tokens and consent sessions are revoked.
                      </p>
                      <p>JWT access tokens already issued remain valid until they expire.</p>
                    </>
                  }
                  confirmLabel="Disable application"
                  onConfirm={() => action(() => disable.mutateAsync(disableReason), "Application disabled")}
                >
                  <div className="grid gap-2">
                    <Label htmlFor="reason">Reason (recorded in the audit log)</Label>
                    <Textarea id="reason" rows={2} value={disableReason} onChange={(e) => setDisableReason(e.target.value)} />
                  </div>
                </ConfirmAction>
              )}
              {d.status === "DISABLED" && (
                <Button variant="outline" onClick={() => action(() => enable.mutateAsync(), "Application enabled")}>
                  <Power className="size-4" /> Enable
                </Button>
              )}
            </Can>
            <Can perm="applications:delete">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon" aria-label="More actions">
                    <MoreHorizontal className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <ConfirmAction
                    trigger={
                      <DropdownMenuItem onSelect={(e) => e.preventDefault()} className="text-destructive focus:text-destructive">
                        <Trash2 className="size-4" /> Delete application
                      </DropdownMenuItem>
                    }
                    title="Delete application?"
                    description={
                      <p>
                        The OAuth client <span className="font-mono">{d.oauth.clientId}</span> is deleted from Hydra together with its
                        tokens and consent sessions. This cannot be undone.
                      </p>
                    }
                    confirmLabel="Delete permanently"
                    typeToConfirm={d.general.name}
                    onConfirm={async () => {
                      try {
                        await remove.mutateAsync();
                        toast.success("Application deleted");
                        router.push("/applications");
                      } catch (err) {
                        toast.error(errorMessage(err));
                      }
                    }}
                  />
                </DropdownMenuContent>
              </DropdownMenu>
            </Can>
          </>
        }
      />

      {d.status === "FAILED" && (
        <Alert variant="destructive" className="mb-6">
          <AlertTriangle className="size-4" />
          <AlertTitle>Provisioning failed</AlertTitle>
          <AlertDescription>
            {d.statusReason ?? "The OAuth client could not be created in Hydra."} Fix the configuration and save to retry, or delete the
            application.
          </AlertDescription>
        </Alert>
      )}
      {d.status === "DISABLED" && d.statusReason && (
        <Alert className="mb-6">
          <PowerOff className="size-4" />
          <AlertTitle>Disabled {formatDate(d.disabledAt)}</AlertTitle>
          <AlertDescription>{d.statusReason}</AlertDescription>
        </Alert>
      )}
      {(d.sync.status === "DRIFTED" || d.sync.status === "MISSING_IN_HYDRA") && (
        <Alert className="mb-6 border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
          <AlertTriangle className="size-4" />
          <AlertTitle>{d.sync.status === "DRIFTED" ? "Configuration drift detected" : "Missing in Hydra"}</AlertTitle>
          <AlertDescription>
            {d.sync.detail}{" "}
            <Can perm="system:reconcile">
              <Link className="underline" href="/reconciliation">
                Open reconciliation
              </Link>
            </Can>
          </AlertDescription>
        </Alert>
      )}

      <Tabs
        value={tab}
        onValueChange={(v) => {
          setTab(v);
          router.replace(`/applications/${id}?tab=${v}`, { scroll: false });
        }}
      >
        <div className="-mx-4 overflow-x-auto px-4 lg:mx-0 lg:px-0">
          <TabsList className="w-max">
            {tabs.map(([k, label]) => (
              <TabsTrigger key={k} value={k}>
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        <TabsContent value="overview" className="mt-6 grid gap-6 xl:grid-cols-2">
          <Section title="Application">
            <KeyValue
              items={[
                {
                  label: isSaml ? "Bridge client ID" : "Client ID",
                  value: d.oauth.clientId ?? "—",
                  copy: d.oauth.clientId ?? undefined,
                  mono: true,
                },
                { label: "Type", value: APPLICATION_TYPE_LABELS[d.general.type] },
                ...(isSaml ? [] : [{ label: "Client type", value: d.oauth.clientType === "PUBLIC" ? "Public" : "Confidential" }]),
                { label: "Owner", value: d.general.owner },
                { label: "Business domain", value: d.general.businessDomain },
                { label: "Environment", value: humanize(d.general.environment.toLowerCase()) },
                { label: "Description", value: d.general.description || "—" },
                { label: "Hydra sync", value: <StatusBadge status={d.sync.status} /> },
                { label: "Created", value: formatDate(d.createdAt) },
                { label: "Last updated", value: formatDate(d.updatedAt) },
              ]}
            />
          </Section>
          {isSaml && d.saml ? (
            <div className="grid content-start gap-6">
              <Section title="Identity provider (give this to the application)">
                <SamlIdpInfo idp={d.saml.idp} />
              </Section>
              <Section title="Service provider">
                <SamlSpSummary saml={d.saml} />
              </Section>
            </div>
          ) : (
            <Section title="OpenID Connect endpoints">
              <EndpointList endpoints={d.endpoints} />
            </Section>
          )}
        </TabsContent>

        {isSaml && (
          <TabsContent value="saml" className="mt-6">
            <Section title="SAML configuration" description="Read by the SAML bridge within seconds of saving.">
              <EditableTab form={form} saving={saving} onSave={save} canEdit={canEdit}>
                <GeneralSection form={form} lockType />
                <hr />
                <SamlSection form={form} idp={d.saml?.idp ?? null} />
              </EditableTab>
            </Section>
          </TabsContent>
        )}

        <TabsContent value="oauth" className="mt-6">
          <Section title="OAuth configuration" description="Stored in Hydra; Hydra is the source of truth for these settings.">
            <EditableTab form={form} saving={saving} onSave={save} canEdit={canEdit}>
              <GeneralSection form={form} lockType />
              <hr />
              <OAuthSection form={form} clientId={d.oauth.clientId} />
            </EditableTab>
          </Section>
        </TabsContent>

        <TabsContent value="redirects" className="mt-6">
          <Section title="Redirect URIs" description="Hydra matches redirect URIs exactly. Edit them in OAuth configuration.">
            <div className="grid gap-6 md:grid-cols-2">
              <UriBlock title="Redirect URIs" uris={d.oauth.redirectUris} />
              <UriBlock title="Post-logout redirect URIs" uris={d.oauth.postLogoutRedirectUris} />
              {d.oauth.allowedCorsOrigins.length > 0 && <UriBlock title="Allowed CORS origins" uris={d.oauth.allowedCorsOrigins} />}
            </div>
            {canEdit && (
              <Button variant="outline" className="mt-4" onClick={() => setTab("oauth")}>
                Edit redirect URIs
              </Button>
            )}
          </Section>
        </TabsContent>

        <TabsContent value="scopes" className="mt-6 grid gap-6">
          <Section title="OAuth scopes and audiences" description="Delegated access the client may request.">
            <div className="grid gap-4">
              <div className="flex flex-wrap gap-1.5">
                {d.oauth.scopes.map((s) => (
                  <Badge key={s} variant="secondary" className="font-mono font-normal">
                    {s}
                  </Badge>
                ))}
              </div>
              <KeyValue items={[{ label: "Audiences", value: d.oauth.audienceValues.join(", ") || "—", mono: true }]} />
            </div>
          </Section>
          <PermissionsSection
            key={d.permissions
              .map((p) => p.id)
              .sort()
              .join(",")}
            detail={d}
            canEdit={canEdit}
          />
        </TabsContent>

        <TabsContent value="providers" className="mt-6">
          <Section title="Identity providers" description="Sign-in methods offered to users of this application.">
            <EditableTab form={form} saving={saving} onSave={save} canEdit={canEdit}>
              <ProvidersSection form={form} />
            </EditableTab>
          </Section>
        </TabsContent>

        <TabsContent value="tokens" className="mt-6 grid gap-6">
          <Section title="Effective lifetimes in Hydra">
            <KeyValue
              items={[
                { label: "Token policy", value: d.token.tokenPolicyName ?? "Default" },
                {
                  label: "Access token",
                  value: formatDuration(
                    d.general.type === "M2M" ? d.token.effective.clientCredentialsTtl : d.token.effective.accessTokenTtl,
                  ),
                },
                ...(d.general.type !== "M2M"
                  ? [
                      { label: "ID token", value: formatDuration(d.token.effective.idTokenTtl) },
                      {
                        label: "Refresh token",
                        value: d.oauth.grantTypes.includes("refresh_token")
                          ? formatDuration(d.token.effective.refreshTokenTtl)
                          : "Not issued",
                      },
                    ]
                  : []),
                { label: "Access token format", value: d.token.accessTokenStrategy === "jwt" ? "JWT" : "Opaque" },
              ]}
            />
          </Section>
          <Section title="Token configuration">
            <EditableTab form={form} saving={saving} onSave={save} canEdit={canEdit}>
              <TokenSection form={form} />
            </EditableTab>
          </Section>
        </TabsContent>

        <TabsContent value="credentials" className="mt-6 grid gap-6">
          <Section
            title="Client authentication"
            actions={
              secretClient ? (
                <Can perm="applications:credentials">
                  <ConfirmAction
                    trigger={
                      <Button variant="outline">
                        <RefreshCw className="size-4" /> Regenerate secret
                      </Button>
                    }
                    title="Rotate client secret?"
                    description={
                      <>
                        <p>
                          A new secret is generated and the current one <strong>stops working immediately</strong> — Hydra stores a single
                          secret per client, so there is no overlap period.
                        </p>
                        <p>Update the application&apos;s configuration right after rotating.</p>
                      </>
                    }
                    confirmLabel="Rotate secret"
                    onConfirm={async () => {
                      try {
                        setIssued(await rotate.mutateAsync());
                      } catch (err) {
                        toast.error(errorMessage(err));
                      }
                    }}
                  />
                </Can>
              ) : undefined
            }
          >
            <KeyValue
              items={[
                { label: "Client ID", value: d.oauth.clientId ?? "—", copy: d.oauth.clientId ?? undefined, mono: true },
                { label: "Authentication method", value: AUTH_METHOD_LABELS[d.oauth.tokenEndpointAuthMethod] },
                ...(d.oauth.tokenEndpointAuthMethod === "private_key_jwt"
                  ? [
                      { label: "Signing algorithm", value: d.oauth.tokenEndpointAuthSigningAlg ?? "—" },
                      { label: "JWKS", value: d.oauth.jwksUri || `${d.oauth.jwks?.keys.length ?? 0} inline key(s)`, mono: true },
                    ]
                  : []),
                { label: "Client secret", value: secretClient ? "Stored hashed in Hydra — never displayed again" : "None" },
              ]}
            />
            {d.oauth.tokenEndpointAuthMethod === "private_key_jwt" && (
              <p className="mt-4 text-sm text-muted-foreground">
                Rotate keys by publishing the new key at the JWKS URI, or by updating the inline JWKS under OAuth configuration.
              </p>
            )}
          </Section>
          <Section title="Credential history" description="Metadata only. Secret values are never stored by Thermis.">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Kind</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Superseded</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {d.credentials.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="flex items-center gap-2">
                      <KeyRound className="size-4 text-muted-foreground" />
                      {humanize(c.kind.toLowerCase())}
                      {c.keyIds.length ? <span className="font-mono text-xs text-muted-foreground">{c.keyIds.join(", ")}</span> : null}
                    </TableCell>
                    <TableCell>
                      <StatusBadge status={c.status === "SUPERSEDED" ? "DISABLED" : c.status} label={humanize(c.status.toLowerCase())} />
                    </TableCell>
                    <TableCell>{formatDate(c.createdAt)}</TableCell>
                    <TableCell>{formatDate(c.supersededAt)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Section>
        </TabsContent>

        <TabsContent value="activity" className="mt-6 grid gap-6">
          <ActivitySection id={id} />
        </TabsContent>
      </Tabs>

      <Dialog open={!!issued} onOpenChange={(o) => !o && setIssued(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>New client credentials</DialogTitle>
            <DialogDescription>Shown once. Store the secret before closing this dialog.</DialogDescription>
          </DialogHeader>
          {issued && <SecretOnce clientId={issued.clientId} clientSecret={issued.clientSecret} />}
          <DialogFooter>
            <Button onClick={() => setIssued(null)}>I have stored the secret</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function UriBlock({ title, uris }: { title: string; uris: string[] }) {
  return (
    <div>
      <div className="mb-2 text-sm font-medium">{title}</div>
      {uris.length === 0 ? (
        <p className="text-sm text-muted-foreground">None</p>
      ) : (
        <ul className="grid gap-1.5">
          {uris.map((u) => (
            <li key={u} className="break-all rounded-md border bg-muted/40 px-3 py-1.5 font-mono text-xs">
              {u}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PermissionsSection({ detail, canEdit }: { detail: ApplicationDetail; canEdit: boolean }) {
  const resources = useApiResources();
  const savePermissions = useUpdateApplicationPermissions(detail.id);
  // Remounted (via `key`) whenever the saved permissions change, so local state starts fresh.
  const initial = useMemo(() => new Set(detail.permissions.map((p) => p.id)), [detail.permissions]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initial));
  const [busy, setBusy] = useState(false);
  const dirty = selected.size !== initial.size || [...selected].some((x) => !initial.has(x));
  const withPerms = (resources.data ?? []).filter((r) => r.permissions.length);
  return (
    <Section
      title="Application permissions"
      description="Entitlements of this client inside resource servers — separate from OAuth scopes. Emitted as the `permissions` claim in access tokens by the Hydra token hook."
      actions={
        canEdit ? (
          <Button
            size="sm"
            disabled={!dirty || busy}
            onClick={async () => {
              setBusy(true);
              try {
                await savePermissions.mutateAsync([...selected]);
                toast.success("Permissions updated");
              } catch (err) {
                toast.error(errorMessage(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            Save permissions
          </Button>
        ) : undefined
      }
    >
      {withPerms.length === 0 ? (
        <p className="text-sm text-muted-foreground">No permissions are defined on any API resource.</p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {withPerms.map((r) => (
            <div key={r.id} className="rounded-lg border p-4">
              <div className="mb-2 text-sm font-medium">{r.name}</div>
              <div className="grid gap-2">
                {r.permissions.map((p) => (
                  <Label key={p.id} className="flex items-start gap-2 font-normal">
                    <Checkbox
                      disabled={!canEdit}
                      checked={selected.has(p.id)}
                      onCheckedChange={(c) => {
                        const n = new Set(selected);
                        if (c) n.add(p.id);
                        else n.delete(p.id);
                        setSelected(n);
                      }}
                      className="mt-0.5"
                    />
                    <span>
                      <span className="font-mono text-xs">{p.name}</span>
                      {p.description && <span className="block text-xs text-muted-foreground">{p.description}</span>}
                    </span>
                  </Label>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

function ActivitySection({ id }: { id: string }) {
  const activity = useApplicationActivity(id);
  const history = useApplicationHistory(id);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <>
      <Section title="Configuration history" description="Every change written to Hydra, with a sanitized snapshot.">
        {!history.data ? (
          <LoadingRows rows={3} />
        ) : (
          <ul className="divide-y">
            {history.data.map((h) => (
              <li key={h.id} className="py-3">
                <button
                  type="button"
                  className="flex w-full items-start justify-between gap-3 text-left"
                  onClick={() => setOpen(open === h.id ? null : h.id)}
                  aria-expanded={open === h.id}
                >
                  <span className="flex items-start gap-3">
                    <History className="mt-0.5 size-4 text-muted-foreground" aria-hidden />
                    <span>
                      <span className="block text-sm font-medium">
                        Version {h.version}: {h.changeSummary}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {h.changedByEmail ?? "system"} · {formatDate(h.createdAt)}
                      </span>
                    </span>
                  </span>
                  <span className="text-xs text-primary">{open === h.id ? "Hide" : "Snapshot"}</span>
                </button>
                {open === h.id && (
                  <pre className="mt-3 max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(h.snapshot, null, 2)}</pre>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>
      <div className="grid gap-6 xl:grid-cols-2">
        <Section title="Administrative activity">
          {!activity.data ? (
            <LoadingRows rows={3} />
          ) : activity.data.audit.length === 0 ? (
            <p className="text-sm text-muted-foreground">No activity.</p>
          ) : (
            <ul className="divide-y">
              {activity.data.audit.map((a) => (
                <li key={a.id} className="flex items-start justify-between gap-3 py-2.5 text-sm">
                  <span>
                    <span className="font-medium">{humanize(a.action)}</span>
                    <span className="block text-xs text-muted-foreground">
                      {a.actorEmail ?? "system"} · {formatDate(a.createdAt)}
                    </span>
                  </span>
                  {a.outcome === "FAILURE" && <StatusBadge status="FAILURE" />}
                </li>
              ))}
            </ul>
          )}
        </Section>
        <Section title="Authentication events">
          {!activity.data ? (
            <LoadingRows rows={3} />
          ) : activity.data.authentication.length === 0 ? (
            <p className="text-sm text-muted-foreground">No sign-ins yet.</p>
          ) : (
            <ul className="divide-y">
              {activity.data.authentication.map((e) => (
                <li key={e.id} className="flex items-start justify-between gap-3 py-2.5 text-sm">
                  <span>
                    <span className="font-medium">{humanize(e.type.toLowerCase())}</span>
                    <span className="block text-xs text-muted-foreground">
                      {e.reason ? `${e.reason} · ` : ""}
                      {formatDate(e.createdAt)}
                    </span>
                  </span>
                  <span className="max-w-32 truncate font-mono text-xs text-muted-foreground" title={e.subject ?? ""}>
                    {e.subject ?? ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </>
  );
}
