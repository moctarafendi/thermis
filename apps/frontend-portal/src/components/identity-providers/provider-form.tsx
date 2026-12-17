"use client";

import { useState } from "react";
import { Controller, useFieldArray, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { CheckCircle2, CircleDashed, Loader2, Plus, Radar, Trash2, TriangleAlert, XCircle } from "lucide-react";
import { toast } from "sonner";
import {
  ENTRA_CLOUD_INSTANCES,
  PROFILE_CLAIMS,
  PROVIDER_STATUSES,
  PROVIDER_TYPE_LABELS,
  PROVIDER_TYPES,
  identityProviderInputSchema,
  type DiscoveryRequest,
  type IdentityProviderInput,
  type IdentityProviderType,
  type ProviderCheck,
  type ProviderDiscoveryDto,
  type ProviderHealthResult,
} from "@thermis/shared";
import { Field, StringListInput, errAt } from "@/components/common/form";
import { KeyValue, StatusBadge } from "@/components/common/page";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { ApiError, errorMessage } from "@/lib/api";
import { useDiscoverProvider, useTestProviderSettings } from "@/lib/mutations/identity-providers";
import { humanize } from "@/lib/format";
import { cn } from "@/lib/utils";

const TYPE_HELP: Record<IdentityProviderType, string> = {
  ENTRA_ID: "Workforce sign-in with a Microsoft Entra ID tenant (single or allow-listed multi-tenant).",
  AZURE_AD_B2C: "An existing Azure AD B2C tenant. Configure one provider per policy / user flow.",
  ENTRA_EXTERNAL_ID: "Customer identity on Microsoft Entra External ID (ciamlogin.com).",
  GENERIC_OIDC: "Any standards-compliant OpenID Provider, via discovery or manual endpoints.",
  LOCAL: "Built-in accounts managed in Thermis (bootstrap and break-glass access).",
};

export function blankProvider(type: IdentityProviderType): IdentityProviderInput {
  const common = {
    name: "",
    description: "",
    tenant: "",
    status: "DRAFT" as const,
    loginButtonLabel: "",
    displayOrder: 100,
    trustEmail: false,
    claimMappings: [],
    userLookupEnabled: false,
    passwordResetUrl: "",
    changePasswordUrl: "",
  };
  const rp = { clientId: "", scopes: ["openid", "profile", "email"] };
  switch (type) {
    case "ENTRA_ID":
      return {
        type,
        ...common,
        ...rp,
        tenantId: "",
        tenancy: "SINGLE_TENANT",
        allowedTenantIds: [],
        cloudInstance: "https://login.microsoftonline.com",
      };
    case "AZURE_AD_B2C":
      return {
        type,
        ...common,
        ...rp,
        scopes: ["openid", "offline_access"],
        tenantName: "",
        tenantId: "",
        policy: "B2C_1_signupsignin",
        customDomain: "",
      };
    case "ENTRA_EXTERNAL_ID":
      return { type, ...common, ...rp, tenantSubdomain: "", tenantId: "", customDomain: "" };
    case "GENERIC_OIDC":
      return {
        type,
        ...common,
        ...rp,
        mode: "discovery",
        discoveryUrl: "",
        issuer: "",
        tokenEndpointAuthMethod: "client_secret_post",
        usePkce: true,
        responseType: "code",
        authorizationEndpoint: "",
        tokenEndpoint: "",
        userinfoEndpoint: "",
        jwksUri: "",
        endSessionEndpoint: "",
      };
    case "LOCAL":
      return { type, ...common, name: "Local Identity", status: "ACTIVE", trustEmail: true };
  }
}

const CHECK_ICON = { pass: CheckCircle2, warn: TriangleAlert, fail: XCircle, skip: CircleDashed } as const;
const CHECK_COLOR = {
  pass: "text-emerald-600 dark:text-emerald-400",
  warn: "text-amber-600 dark:text-amber-400",
  fail: "text-red-600 dark:text-red-400",
  skip: "text-muted-foreground",
} as const;

export function CheckList({ checks }: { checks: ProviderCheck[] }) {
  return (
    <ul className="divide-y rounded-lg border">
      {checks.map((c) => {
        const Icon = CHECK_ICON[c.status];
        return (
          <li key={c.id} className="flex items-start gap-3 px-3 py-2.5 text-sm">
            <Icon className={cn("mt-0.5 size-4 shrink-0", CHECK_COLOR[c.status])} aria-hidden />
            <div className="min-w-0">
              <div className="font-medium">
                {c.label} <span className="sr-only">: {c.status}</span>
              </div>
              <div className="break-all text-xs text-muted-foreground">{c.detail}</div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

interface Props {
  initial: IdentityProviderInput;
  mode: "create" | "edit";
  hasStoredSecret?: boolean;
  submitLabel: string;
  onSubmit: (values: IdentityProviderInput) => Promise<void>;
  callbackUrl?: string;
}

export function ProviderForm({ initial, mode, hasStoredSecret, submitLabel, onSubmit, callbackUrl }: Props) {
  const form = useForm<IdentityProviderInput>({ resolver: zodResolver(identityProviderInputSchema) as never, defaultValues: initial });
  const { control, register, formState, reset, getValues, setError } = form;
  const type = useWatch({ control, name: "type" }) as IdentityProviderType;
  const mode2 = useWatch({ control, name: "mode" as never }) as unknown as "discovery" | "manual" | undefined;
  const tenancy = useWatch({ control, name: "tenancy" as never }) as unknown as string | undefined;
  const mappings = useFieldArray({ control, name: "claimMappings" });
  const discoverMetadata = useDiscoverProvider();
  const testSettings = useTestProviderSettings();
  const [discovery, setDiscovery] = useState<ProviderDiscoveryDto | null>(null);
  const [test, setTest] = useState<ProviderHealthResult | null>(null);
  const [busy, setBusy] = useState<"discover" | "test" | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const e = (p: string) => errAt(formState.errors, p);
  const oidc = type !== "LOCAL";

  async function discover() {
    setBusy("discover");
    setDiscovery(null);
    try {
      const v = getValues() as Record<string, unknown>;
      const body =
        type === "GENERIC_OIDC"
          ? { type, discoveryUrl: v.discoveryUrl, issuer: v.issuer }
          : type === "ENTRA_ID"
            ? { type, tenantId: v.tenantId, tenancy: v.tenancy, cloudInstance: v.cloudInstance }
            : type === "AZURE_AD_B2C"
              ? { type, tenantName: v.tenantName, tenantId: v.tenantId, policy: v.policy, customDomain: v.customDomain }
              : { type, tenantSubdomain: v.tenantSubdomain, tenantId: v.tenantId, customDomain: v.customDomain };
      const res = await discoverMetadata.mutateAsync(body as DiscoveryRequest);
      setDiscovery(res);
      if (res.metadata && type === "GENERIC_OIDC" && !v.issuer) form.setValue("issuer" as never, res.metadata.issuer as never);
    } catch (err) {
      if (err instanceof ApiError) err.details.forEach((d) => setError(d.path as never, { message: d.message }));
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const runTest = form.handleSubmit(async (values) => {
    setBusy("test");
    setTest(null);
    try {
      setTest(await testSettings.mutateAsync(values));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  });

  const submit = form.handleSubmit(async (values) => {
    setSubmitError(null);
    try {
      await onSubmit(values);
    } catch (err) {
      if (err instanceof ApiError) err.details.forEach((d) => setError(d.path as never, { message: d.message }));
      setSubmitError(errorMessage(err));
    }
  });

  return (
    <form
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
      noValidate
      className="grid gap-6"
    >
      <section className="rounded-lg border bg-card p-5">
        <h2 className="mb-4 font-medium">Provider type</h2>
        <Controller
          control={control}
          name="type"
          render={({ field }) => (
            <RadioGroup
              value={field.value}
              disabled={mode === "edit"}
              onValueChange={(v) => {
                const name = getValues("name");
                reset({ ...blankProvider(v as IdentityProviderType), ...(name ? { name } : {}) } as IdentityProviderInput);
                setDiscovery(null);
                setTest(null);
              }}
              className="grid gap-3 md:grid-cols-2 xl:grid-cols-3"
            >
              {PROVIDER_TYPES.map((t) => (
                <Label
                  key={t}
                  htmlFor={`pt-${t}`}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 rounded-lg border p-4 font-normal has-[:checked]:border-primary has-[:checked]:bg-primary/5",
                    mode === "edit" && "cursor-not-allowed opacity-70",
                  )}
                >
                  <RadioGroupItem id={`pt-${t}`} value={t} className="mt-0.5" />
                  <span>
                    <span className="block font-medium">{PROVIDER_TYPE_LABELS[t]}</span>
                    <span className="block text-xs text-muted-foreground">{TYPE_HELP[t]}</span>
                  </span>
                </Label>
              ))}
            </RadioGroup>
          )}
        />
      </section>

      <section className="grid gap-5 rounded-lg border bg-card p-5">
        <h2 className="font-medium">General</h2>
        <div className="grid gap-5 md:grid-cols-2">
          <Field label="Provider name" htmlFor="pname" required error={e("name")}>
            <Input id="pname" {...register("name")} placeholder="Corporate Microsoft Entra ID" />
          </Field>
          <Field label="Tenant / organisation" htmlFor="ptenant" error={e("tenant")}>
            <Input id="ptenant" {...register("tenant")} placeholder="Astra International" />
          </Field>
        </div>
        <Field label="Description" htmlFor="pdesc" error={e("description")}>
          <Textarea id="pdesc" rows={2} {...register("description")} />
        </Field>
        <div className="grid gap-5 md:grid-cols-3">
          <Field label="Status" error={e("status")} hint="Only active providers appear on the sign-in page.">
            <Controller
              control={control}
              name="status"
              render={({ field }) => (
                <Select value={field.value} onValueChange={field.onChange}>
                  <SelectTrigger aria-label="Status">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PROVIDER_STATUSES.map((s) => (
                      <SelectItem key={s} value={s}>
                        {humanize(s.toLowerCase())}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </Field>
          <Field label="Sign-in button label" htmlFor="plabel" error={e("loginButtonLabel")}>
            <Input id="plabel" {...register("loginButtonLabel")} placeholder="Sign in with Astra SSO" />
          </Field>
          <Field label="Display order" htmlFor="porder" error={e("displayOrder")}>
            <Input id="porder" type="number" {...register("displayOrder", { valueAsNumber: true })} />
          </Field>
        </div>
        <Controller
          control={control}
          name="trustEmail"
          render={({ field }) => (
            <Label className="flex items-start justify-between gap-4 rounded-lg border p-4 font-normal">
              <span>
                <span className="block font-medium">Treat e-mail addresses as verified</span>
                <span className="block text-xs text-muted-foreground">
                  Only for directories you control (e.g. a single-tenant workforce directory). Otherwise email_verified is taken from the
                  provider.
                </span>
              </span>
              <Switch checked={!!field.value} onCheckedChange={field.onChange} />
            </Label>
          )}
        />
        {oidc && (
          <div className="grid gap-4 rounded-lg border p-4">
            <div>
              <h3 className="text-sm font-medium">E-mail-first sign-in</h3>
              <p className="text-xs text-muted-foreground">
                Used when an e-mail domain is mapped to this provider on the E-mail domains page.
              </p>
            </div>
            {type !== "GENERIC_OIDC" && (
              <Controller
                control={control}
                name="userLookupEnabled"
                render={({ field }) => (
                  <Label className="flex items-start justify-between gap-4 font-normal">
                    <span>
                      <span className="block font-medium">Check that the account exists before redirecting</span>
                      <span className="block text-xs text-muted-foreground">
                        Queries Microsoft Graph with this provider&apos;s client credentials. The app registration needs the Graph
                        application permission User.Read.All with admin consent. If Graph cannot be reached, sign-in continues.
                      </span>
                    </span>
                    <Switch checked={!!field.value} onCheckedChange={field.onChange} />
                  </Label>
                )}
              />
            )}
            <Field
              label="Password reset URL"
              htmlFor="preset"
              error={e("passwordResetUrl")}
              hint={
                type === "AZURE_AD_B2C"
                  ? "Authorize URL of the B2C password reset user flow. Its redirect_uri must be <login app>/login/password-reset/return. login_hint is added automatically."
                  : "Where 'Forgot password?' sends users, e.g. https://passwordreset.microsoftonline.com/. Leave empty to hide password reset for this provider."
              }
            >
              <Input id="preset" className="font-mono text-xs" {...register("passwordResetUrl")} placeholder="https://" />
            </Field>
            <Field
              label="Change password URL"
              htmlFor="pchange"
              error={e("changePasswordUrl")}
              hint={
                type === "AZURE_AD_B2C"
                  ? "Authorize URL of the B2C change password user flow (Duende ADB2CUrl:ChangePasswordPolicy). Its redirect_uri must be <issuer host>/Account/CallbackChangePassword. The first active B2C provider with this URL also serves e-mail domains that are not registered."
                  : "Where /Account/ChangePassword sends users of this provider (Duende ADUrl:ChangePasswordPolicy). Leave empty if this provider has no change password page."
              }
            >
              <Input id="pchange" className="font-mono text-xs" {...register("changePasswordUrl")} placeholder="https://" />
            </Field>
          </div>
        )}
      </section>

      {oidc && (
        <section className="grid gap-5 rounded-lg border bg-card p-5">
          <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
            <h2 className="font-medium">
              {type === "GENERIC_OIDC" ? "OpenID Connect configuration" : `${PROVIDER_TYPE_LABELS[type]} configuration`}
            </h2>
            {(type !== "GENERIC_OIDC" || mode2 !== "manual") && (
              <Button type="button" variant="outline" size="sm" onClick={discover} disabled={busy !== null}>
                {busy === "discover" ? <Loader2 className="size-4 animate-spin" /> : <Radar className="size-4" />} Discover metadata
              </Button>
            )}
          </div>

          {type === "ENTRA_ID" && (
            <div className="grid gap-5 md:grid-cols-2">
              <Field label="Tenant ID" htmlFor="tid" required error={e("tenantId")} hint="Directory (tenant) GUID or verified domain.">
                <Input
                  id="tid"
                  {...register("tenantId" as never)}
                  placeholder="00000000-0000-0000-0000-000000000000"
                  className="font-mono text-xs"
                />
              </Field>
              <Field label="Cloud instance" error={e("cloudInstance")}>
                <Controller
                  control={control}
                  name={"cloudInstance" as never}
                  render={({ field }) => (
                    <Select value={field.value as string} onValueChange={field.onChange}>
                      <SelectTrigger aria-label="Cloud instance">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {ENTRA_CLOUD_INSTANCES.map((c) => (
                          <SelectItem key={c} value={c}>
                            {c.replace("https://", "")}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
              </Field>
              <Field label="Tenancy" error={e("tenancy")}>
                <Controller
                  control={control}
                  name={"tenancy" as never}
                  render={({ field }) => (
                    <Select value={field.value as string} onValueChange={field.onChange}>
                      <SelectTrigger aria-label="Tenancy">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="SINGLE_TENANT">Single tenant</SelectItem>
                        <SelectItem value="MULTI_TENANT">Multi-tenant (allow-listed)</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                />
              </Field>
              {tenancy === "MULTI_TENANT" && (
                <Controller
                  control={control}
                  name={"allowedTenantIds" as never}
                  render={({ field }) => (
                    <Field
                      label="Allowed tenant IDs"
                      htmlFor="allowed"
                      required
                      error={e("allowedTenantIds")}
                      hint="The organizations authority accepts any tenant; only these may sign in."
                    >
                      <StringListInput
                        id="allowed"
                        value={(field.value as string[]) ?? []}
                        onChange={field.onChange}
                        placeholder="tenant GUID"
                        validate={(v) => (/^[0-9a-f-]{36}$/i.test(v) ? null : "Must be a GUID")}
                      />
                    </Field>
                  )}
                />
              )}
            </div>
          )}

          {type === "AZURE_AD_B2C" && (
            <div className="grid gap-5 md:grid-cols-2">
              <Field label="Tenant name" htmlFor="b2cname" required error={e("tenantName")} hint="contoso for contoso.onmicrosoft.com">
                <Input id="b2cname" {...register("tenantName" as never)} />
              </Field>
              <Field label="Tenant ID" htmlFor="b2ctid" required error={e("tenantId")}>
                <Input id="b2ctid" {...register("tenantId" as never)} className="font-mono text-xs" />
              </Field>
              <Field label="Policy / user flow" htmlFor="policy" required error={e("policy")} hint="Each policy is a separate provider.">
                <Input id="policy" {...register("policy" as never)} placeholder="B2C_1_signupsignin" />
              </Field>
              <Field label="Custom domain" htmlFor="b2cdomain" error={e("customDomain")} hint="Optional, e.g. login.contoso.com">
                <Input id="b2cdomain" {...register("customDomain" as never)} />
              </Field>
            </div>
          )}

          {type === "ENTRA_EXTERNAL_ID" && (
            <div className="grid gap-5 md:grid-cols-2">
              <Field
                label="Tenant subdomain"
                htmlFor="ciamsub"
                required
                error={e("tenantSubdomain")}
                hint="contoso for contoso.ciamlogin.com"
              >
                <Input id="ciamsub" {...register("tenantSubdomain" as never)} />
              </Field>
              <Field label="Tenant ID" htmlFor="ciamtid" required error={e("tenantId")}>
                <Input id="ciamtid" {...register("tenantId" as never)} className="font-mono text-xs" />
              </Field>
              <Field label="Custom URL domain" htmlFor="ciamdomain" error={e("customDomain")} hint="Optional">
                <Input id="ciamdomain" {...register("customDomain" as never)} />
              </Field>
              <Alert className="md:col-span-2">
                <AlertDescription className="text-xs">
                  External ID user flows are linked to the app registration in the tenant (not passed in the URL as with B2C). The issuer is
                  taken from the tenant&apos;s metadata and enforced exactly at sign-in.
                </AlertDescription>
              </Alert>
            </div>
          )}

          {type === "GENERIC_OIDC" && (
            <>
              <Controller
                control={control}
                name={"mode" as never}
                render={({ field }) => (
                  <RadioGroup value={field.value as string} onValueChange={field.onChange} className="flex gap-6">
                    <Label className="flex items-center gap-2 font-normal">
                      <RadioGroupItem value="discovery" /> Discovery (.well-known)
                    </Label>
                    <Label className="flex items-center gap-2 font-normal">
                      <RadioGroupItem value="manual" /> Manual endpoints
                    </Label>
                  </RadioGroup>
                )}
              />
              <div className="grid gap-5 md:grid-cols-2">
                <Field label="Issuer URL" htmlFor="issuer" error={e("issuer")} required={mode2 === "manual"}>
                  <Input id="issuer" {...register("issuer" as never)} placeholder="https://idp.example.com" />
                </Field>
                {mode2 !== "manual" && (
                  <Field
                    label="Discovery URL"
                    htmlFor="disc"
                    error={e("discoveryUrl")}
                    hint="Defaults to {issuer}/.well-known/openid-configuration"
                  >
                    <Input id="disc" {...register("discoveryUrl" as never)} />
                  </Field>
                )}
              </div>
              {mode2 === "manual" && (
                <div className="grid gap-5 md:grid-cols-2">
                  <Field label="Authorization endpoint" htmlFor="authz" required error={e("authorizationEndpoint")}>
                    <Input id="authz" {...register("authorizationEndpoint" as never)} />
                  </Field>
                  <Field label="Token endpoint" htmlFor="tokenep" required error={e("tokenEndpoint")}>
                    <Input id="tokenep" {...register("tokenEndpoint" as never)} />
                  </Field>
                  <Field label="JWKS URI" htmlFor="jwks" required error={e("jwksUri")}>
                    <Input id="jwks" {...register("jwksUri" as never)} />
                  </Field>
                  <Field label="UserInfo endpoint" htmlFor="userinfo" error={e("userinfoEndpoint")}>
                    <Input id="userinfo" {...register("userinfoEndpoint" as never)} />
                  </Field>
                  <Field label="End session endpoint" htmlFor="endsess" error={e("endSessionEndpoint")}>
                    <Input id="endsess" {...register("endSessionEndpoint" as never)} />
                  </Field>
                </div>
              )}
              <div className="grid gap-5 md:grid-cols-2">
                <Field label="Client authentication" error={e("tokenEndpointAuthMethod")}>
                  <Controller
                    control={control}
                    name={"tokenEndpointAuthMethod" as never}
                    render={({ field }) => (
                      <Select value={field.value as string} onValueChange={field.onChange}>
                        <SelectTrigger aria-label="Client authentication">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="client_secret_post">client_secret_post</SelectItem>
                          <SelectItem value="client_secret_basic">client_secret_basic</SelectItem>
                          <SelectItem value="none">none (public)</SelectItem>
                        </SelectContent>
                      </Select>
                    )}
                  />
                </Field>
                <Controller
                  control={control}
                  name={"usePkce" as never}
                  render={({ field }) => (
                    <Label className="flex items-center justify-between gap-4 rounded-lg border p-4 font-normal">
                      <span className="font-medium">Use PKCE (S256) upstream</span>
                      <Switch checked={!!field.value} onCheckedChange={field.onChange} />
                    </Label>
                  )}
                />
              </div>
            </>
          )}

          <div className="grid gap-5 md:grid-cols-2">
            <Field
              label="Client ID"
              htmlFor="cid"
              required
              error={e("clientId")}
              hint="Application (client) ID registered at the provider."
            >
              <Input id="cid" {...register("clientId" as never)} className="font-mono text-xs" autoComplete="off" />
            </Field>
            <Field
              label="Client secret"
              htmlFor="csecret"
              error={e("clientSecret")}
              hint={
                mode === "edit" && hasStoredSecret
                  ? "Stored encrypted. Leave blank to keep the current secret."
                  : "Stored encrypted; never displayed again."
              }
            >
              <Input
                id="csecret"
                type="password"
                autoComplete="new-password"
                // Blank = keep the stored secret. Without setValueAs the empty input would be sent as ""
                // (react-hook-form reads it from the DOM) and the schema rejects an empty secret.
                {...register("clientSecret" as never, { setValueAs: (v: string) => (v === "" ? undefined : v) })}
                placeholder={mode === "edit" && hasStoredSecret ? "••••••••  (unchanged)" : ""}
              />
            </Field>
          </div>
          <Controller
            control={control}
            name={"scopes" as never}
            render={({ field }) => (
              <Field
                label="Scopes"
                htmlFor="scopes"
                error={e("scopes")}
                hint="Requested from the upstream provider. Response type is always 'code'."
              >
                <StringListInput id="scopes" value={(field.value as string[]) ?? []} onChange={field.onChange} placeholder="openid" />
              </Field>
            )}
          />
          {callbackUrl && <KeyValue items={[{ label: "Callback (redirect) URL", value: callbackUrl, copy: callbackUrl, mono: true }]} />}

          {discovery && (
            <div className="grid gap-3">
              <div className="text-sm font-medium">
                Discovery result{" "}
                {discovery.metadata ? <StatusBadge status="HEALTHY" label="Valid" /> : <StatusBadge status="UNHEALTHY" label="Rejected" />}
              </div>
              <CheckList checks={discovery.checks} />
              {discovery.metadata && (
                <KeyValue
                  items={[
                    { label: "Authority", value: discovery.authority, mono: true },
                    { label: "Issuer", value: discovery.metadata.issuer, mono: true },
                    { label: "Authorization endpoint", value: discovery.metadata.authorizationEndpoint, mono: true },
                    { label: "Token endpoint", value: discovery.metadata.tokenEndpoint, mono: true },
                    { label: "UserInfo endpoint", value: discovery.metadata.userinfoEndpoint ?? "—", mono: true },
                    { label: "JWKS URI", value: discovery.metadata.jwksUri, mono: true },
                  ]}
                />
              )}
            </div>
          )}
        </section>
      )}

      {oidc && (
        <section className="grid gap-4 rounded-lg border bg-card p-5">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="font-medium">Claims mapping</h2>
              <p className="text-xs text-muted-foreground">
                Override which upstream claim fills each Thermis profile claim. Dotted paths and indexes are supported (e.g. emails.0).
              </p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => mappings.append({ sourceClaim: "", targetClaim: "email" })}>
              <Plus className="size-4" /> Add mapping
            </Button>
          </div>
          {mappings.fields.map((f, i) => (
            <div key={f.id} className="grid items-start gap-3 md:grid-cols-[1fr_1fr_auto]">
              <Field label="Upstream claim" htmlFor={`src-${i}`} error={e(`claimMappings.${i}.sourceClaim`)}>
                <Input id={`src-${i}`} {...register(`claimMappings.${i}.sourceClaim`)} className="font-mono text-xs" />
              </Field>
              <Field label="Thermis claim" error={e(`claimMappings.${i}.targetClaim`)}>
                <Controller
                  control={control}
                  name={`claimMappings.${i}.targetClaim`}
                  render={({ field }) => (
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectTrigger aria-label="Target claim">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {PROFILE_CLAIMS.map((c) => (
                          <SelectItem key={c} value={c}>
                            {c}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
              </Field>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="mt-6"
                aria-label="Remove mapping"
                onClick={() => mappings.remove(i)}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          ))}
        </section>
      )}

      {test && (
        <section className="grid gap-3 rounded-lg border bg-card p-5">
          <div className="flex items-center gap-2 font-medium">
            Connection test <StatusBadge status={test.status} />{" "}
            <span className="text-xs font-normal text-muted-foreground">{test.durationMs} ms</span>
          </div>
          <CheckList checks={test.checks} />
        </section>
      )}
      {submitError && (
        <Alert variant="destructive">
          <AlertDescription>{submitError}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        {oidc && (
          <Button type="button" variant="outline" onClick={() => void runTest()} disabled={busy !== null}>
            {busy === "test" ? <Loader2 className="size-4 animate-spin" /> : <Radar className="size-4" />} Test connection
          </Button>
        )}
        <Button type="submit" disabled={formState.isSubmitting}>
          {formState.isSubmitting && <Loader2 className="size-4 animate-spin" />} {submitLabel}
        </Button>
      </div>
    </form>
  );
}
