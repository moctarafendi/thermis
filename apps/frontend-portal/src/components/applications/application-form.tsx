"use client";

import { useMemo, useState } from "react";
import { Controller, useFieldArray, useWatch, type UseFormReturn } from "react-hook-form";
import { Info, Plus, Trash2 } from "lucide-react";
import {
  ACCESS_TOKEN_STRATEGIES,
  APPLICATION_PROFILES,
  APPLICATION_TYPE_LABELS,
  APPLICATION_TYPES,
  AUTH_METHOD_LABELS,
  CLAIM_SOURCES,
  CLAIM_TARGETS,
  ENVIRONMENTS,
  GRANT_TYPE_LABELS,
  JWT_SIGNING_ALGS,
  PROFILE_CLAIMS,
  PROVIDER_TYPE_LABELS,
  TTL_LIMITS,
  checkCorsOrigin,
  checkRedirectUri,
  defaultsForType,
  type ApplicationInput,
  type ApplicationType,
  type DeploymentEnvironment,
} from "@thermis/shared";
import { Field, StringListInput, errAt } from "@/components/common/form";
import { StatusBadge } from "@/components/common/page";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { formatDuration, humanize } from "@/lib/format";
import { applyTypeChange, toggleProvider, unknownDomainCandidates } from "@/lib/application-rules";
import { useApiResources, useProviders, useScopes, useTokenPolicies } from "@/lib/queries";
import { cn } from "@/lib/utils";

export type AppForm = UseFormReturn<ApplicationInput>;

/** Fields validated per wizard step (react-hook-form `trigger` paths). */
export const STEP_FIELDS = {
  general: ["general"],
  oauth: ["oauth"],
  identityProviders: ["identityProviders"],
  token: ["token"],
  saml: ["saml"],
} as const;

export function emptyApplication(type: ApplicationType = "WEB"): ApplicationInput {
  const d = defaultsForType(type);
  return {
    general: { name: "", description: "", type, owner: "", businessDomain: "", environment: "DEVELOPMENT", logoUrl: "" },
    oauth: {
      tokenEndpointAuthMethod: d.tokenEndpointAuthMethod,
      jwksUri: "",
      grantTypes: d.grantTypes as ApplicationInput["oauth"]["grantTypes"],
      redirectUris: [],
      postLogoutRedirectUris: [],
      allowedCorsOrigins: [],
      scopes: d.scopes,
      audiences: [],
      requireConsent: true,
      requirePkce: d.requirePkce,
    },
    identityProviders: { providerIds: [] },
    token: { claims: [] },
  };
}

/** Merges server-side validation details into the form so they show next to fields. */
export function applyServerErrors(form: AppForm, details: { path: string; message: string }[]) {
  for (const d of details) {
    const path = d.path.replace(/\.(\d+)$/, "") as never;
    form.setError(path, {
      type: "server",
      message: d.path.match(/\.(\d+)$/) ? `${d.message} (item ${Number(d.path.split(".").pop()) + 1})` : d.message,
    });
  }
}

const Hint = ({ children }: { children: React.ReactNode }) => (
  <Alert className="border-dashed bg-muted/30">
    <Info className="size-4" />
    <AlertDescription className="text-xs">{children}</AlertDescription>
  </Alert>
);

// ─────────────────────────────── Step 1 ───────────────────────────────

export function GeneralSection({ form, lockType }: { form: AppForm; lockType?: boolean }) {
  const { register, formState, control, setValue, getValues } = form;
  const e = (p: string) => errAt(formState.errors, p);
  return (
    <div className="grid gap-5">
      <div className="grid gap-5 md:grid-cols-2">
        <Field label="Application name" htmlFor="name" required error={e("general.name")}>
          <Input id="name" {...register("general.name")} placeholder="Customer Portal" aria-invalid={!!e("general.name")} />
        </Field>
        <Field
          label="Application owner"
          htmlFor="owner"
          required
          error={e("general.owner")}
          hint="Team or person accountable for this application"
        >
          <Input id="owner" {...register("general.owner")} placeholder="CRM Platform Team" />
        </Field>
      </div>
      <Field label="Description" htmlFor="description" error={e("general.description")}>
        <Textarea id="description" rows={3} {...register("general.description")} />
      </Field>
      <Field
        label="Application type"
        required
        error={e("general.type")}
        hint={lockType ? "The type determines the client profile and cannot be changed after registration." : undefined}
      >
        <Controller
          control={control}
          name="general.type"
          render={({ field }) => (
            <RadioGroup
              className="grid gap-3 sm:grid-cols-2"
              value={field.value}
              disabled={lockType}
              onValueChange={(v) => {
                // The rules live in applyTypeChange (lib/application-rules.ts).
                const next = applyTypeChange(getValues(), v as ApplicationType);
                field.onChange(next.general.type);
                setValue("oauth", next.oauth);
                setValue("identityProviders", next.identityProviders);
                setValue("saml", next.saml);
              }}
            >
              {APPLICATION_TYPES.map((t) => {
                const p = APPLICATION_PROFILES[t];
                return (
                  <Label
                    key={t}
                    htmlFor={`type-${t}`}
                    className={cn(
                      "flex cursor-pointer items-start gap-3 rounded-lg border p-4 font-normal has-[:checked]:border-primary has-[:checked]:bg-primary/5",
                      lockType && "cursor-not-allowed opacity-70",
                    )}
                  >
                    <RadioGroupItem id={`type-${t}`} value={t} className="mt-0.5" />
                    <span>
                      <span className="block font-medium">{APPLICATION_TYPE_LABELS[t]}</span>
                      <span className="block text-xs text-muted-foreground">
                        {t === "SAML"
                          ? "SAML 2.0 service provider · signs in through the SAML bridge"
                          : p.clientType === "PUBLIC"
                            ? "Public client · PKCE required · no secret"
                            : t === "M2M"
                              ? "Confidential · client credentials grant"
                              : "Confidential · authorization code"}
                      </span>
                    </span>
                  </Label>
                );
              })}
            </RadioGroup>
          )}
        />
      </Field>
      <div className="grid gap-5 md:grid-cols-2">
        <Field label="Business domain" htmlFor="domain" required error={e("general.businessDomain")}>
          <Input id="domain" {...register("general.businessDomain")} placeholder="Customer" />
        </Field>
        <Field label="Environment" required error={e("general.environment")}>
          <Controller
            control={control}
            name="general.environment"
            render={({ field }) => (
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger aria-label="Environment">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ENVIRONMENTS.map((env) => (
                    <SelectItem key={env} value={env}>
                      {humanize(env.toLowerCase())}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
        </Field>
      </div>
      <Field
        label="Application logo URL"
        htmlFor="logo"
        error={e("general.logoUrl")}
        hint="Optional. Shown on the sign-in and consent screens. Must be https."
      >
        <Input id="logo" {...register("general.logoUrl")} placeholder="https://cdn.example.com/logo.png" />
      </Field>
    </div>
  );
}

// ─────────────────────────────── Step 2 ───────────────────────────────

const formatJwks = (v: unknown) => (v ? JSON.stringify(v, null, 2) : "");

/**
 * JSON editor for the inline JWKS. The text being typed (possibly not valid JSON yet) lives here;
 * when the form value changes from outside (reset, Discard, reload) the text is rebuilt from it.
 */
function JwksInput({
  value,
  onChange,
  onValid,
  onInvalid,
}: {
  value: unknown;
  onChange: (v: unknown) => void;
  onValid: () => void;
  onInvalid: () => void;
}) {
  const [text, setText] = useState(() => formatJwks(value));
  // The form value the text currently stands for, compared as JSON (the form may hand back a copy).
  const json = JSON.stringify(value ?? null);
  const [shown, setShown] = useState(json);
  if (json !== shown) {
    setShown(json);
    setText(formatJwks(value));
  }
  return (
    <Textarea
      rows={5}
      className="font-mono text-xs"
      value={text}
      placeholder='{"keys":[{"kty":"RSA","kid":"key-1","n":"…","e":"AQAB"}]}'
      onChange={(ev) => {
        setText(ev.target.value);
        const v = ev.target.value.trim();
        if (!v) {
          setShown("null");
          onChange(undefined);
          return;
        }
        try {
          const parsed: unknown = JSON.parse(v);
          setShown(JSON.stringify(parsed));
          onChange(parsed);
          onValid();
        } catch {
          onInvalid();
        }
      }}
    />
  );
}

export function OAuthSection({ form, clientId }: { form: AppForm; clientId?: string | null }) {
  const { control, formState, register, setValue } = form;
  const e = (p: string) => errAt(formState.errors, p);
  const type = useWatch({ control, name: "general.type" }) as ApplicationType;
  const environment = useWatch({ control, name: "general.environment" }) as DeploymentEnvironment;
  const method = useWatch({ control, name: "oauth.tokenEndpointAuthMethod" });
  const grants = useWatch({ control, name: "oauth.grantTypes" }) ?? [];
  const profile = APPLICATION_PROFILES[type];
  const scopes = useScopes();
  const resources = useApiResources();
  const userFacing = type !== "M2M";

  const identityScopes = (scopes.data ?? []).filter((s) => s.kind === "IDENTITY");
  const resourceScopes = (scopes.data ?? []).filter((s) => s.kind === "RESOURCE");

  return (
    <div className="grid gap-6">
      <div className="grid gap-5 md:grid-cols-2">
        <Field label="Client ID" hint={clientId ? undefined : "Generated by Hydra when the application is registered."}>
          <Input value={clientId ?? "Assigned by Hydra"} disabled className="font-mono text-xs" />
        </Field>
        <Field label="Client authentication method" required error={e("oauth.tokenEndpointAuthMethod")}>
          <Controller
            control={control}
            name="oauth.tokenEndpointAuthMethod"
            render={({ field }) => (
              <Select value={field.value} onValueChange={field.onChange} disabled={profile.authMethods.length === 1}>
                <SelectTrigger aria-label="Client authentication method">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {profile.authMethods.map((m) => (
                    <SelectItem key={m} value={m}>
                      {AUTH_METHOD_LABELS[m]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
        </Field>
      </div>
      {profile.clientType === "PUBLIC" && (
        <Hint>
          Single page and native applications are public clients: they never receive a client secret and must use Authorization Code with
          PKCE (S256). Hydra enforces PKCE for public clients globally.
        </Hint>
      )}

      {method === "private_key_jwt" && (
        <div className="grid gap-5 rounded-lg border p-4">
          <Field label="Signing algorithm" required error={e("oauth.tokenEndpointAuthSigningAlg")}>
            <Controller
              control={control}
              name="oauth.tokenEndpointAuthSigningAlg"
              render={({ field }) => (
                <Select value={field.value ?? ""} onValueChange={field.onChange}>
                  <SelectTrigger aria-label="Signing algorithm">
                    <SelectValue placeholder="Select algorithm" />
                  </SelectTrigger>
                  <SelectContent>
                    {JWT_SIGNING_ALGS.map((a) => (
                      <SelectItem key={a} value={a}>
                        {a}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </Field>
          <Field
            label="JWKS URI"
            htmlFor="jwksUri"
            error={e("oauth.jwksUri")}
            hint="Where Hydra fetches the client's public keys. Leave empty to paste a JWKS instead."
          >
            <Input id="jwksUri" {...register("oauth.jwksUri")} placeholder="https://app.example.com/.well-known/jwks.json" />
          </Field>
          <Controller
            control={control}
            name="oauth.jwks"
            render={({ field, fieldState }) => (
              <Field
                label="Inline public JWKS"
                error={fieldState.error?.message ?? e("oauth.jwks")}
                hint="Public keys only. Private key parameters are rejected."
              >
                <JwksInput
                  value={field.value}
                  onChange={field.onChange}
                  onValid={() => form.clearErrors("oauth.jwks")}
                  onInvalid={() => form.setError("oauth.jwks", { type: "manual", message: "Not valid JSON" })}
                />
              </Field>
            )}
          />
        </div>
      )}

      <Field label="Grant types" required error={e("oauth.grantTypes")}>
        <div className="flex flex-wrap gap-4">
          {profile.grantTypes.map((g) => {
            const required = g === profile.requiredGrant;
            return (
              <Label key={g} className="flex items-center gap-2 font-normal">
                <Checkbox
                  checked={grants.includes(g)}
                  disabled={required}
                  onCheckedChange={(c) =>
                    setValue("oauth.grantTypes", c ? [...grants, g] : grants.filter((x) => x !== g), {
                      shouldValidate: formState.isSubmitted,
                    })
                  }
                />
                {GRANT_TYPE_LABELS[g]}
                {required && <span className="text-xs text-muted-foreground">(required)</span>}
              </Label>
            );
          })}
        </div>
      </Field>

      {userFacing && (
        <>
          <Controller
            control={control}
            name="oauth.redirectUris"
            render={({ field }) => (
              <Field
                label="Redirect URIs"
                htmlFor="redirect"
                required
                error={e("oauth.redirectUris")}
                hint={
                  type === "NATIVE"
                    ? "https, loopback (http://127.0.0.1:port) or reverse-domain private-use scheme (com.example.app:/callback)."
                    : "Exact match. https required (http://localhost allowed outside Production). No wildcards or fragments."
                }
              >
                <StringListInput
                  id="redirect"
                  value={field.value ?? []}
                  onChange={field.onChange}
                  placeholder="https://app.example.com/auth/callback"
                  validate={(v) => checkRedirectUri(v, type, environment).reason ?? null}
                />
              </Field>
            )}
          />
          <Controller
            control={control}
            name="oauth.postLogoutRedirectUris"
            render={({ field }) => (
              <Field label="Post-logout redirect URIs" htmlFor="postlogout" error={e("oauth.postLogoutRedirectUris")}>
                <StringListInput
                  id="postlogout"
                  value={field.value ?? []}
                  onChange={field.onChange}
                  placeholder="https://app.example.com/"
                  validate={(v) => checkRedirectUri(v, type, environment).reason ?? null}
                />
              </Field>
            )}
          />
        </>
      )}
      {profile.corsAllowed && (
        <Controller
          control={control}
          name="oauth.allowedCorsOrigins"
          render={({ field }) => (
            <Field
              label="Allowed CORS origins"
              htmlFor="cors"
              error={e("oauth.allowedCorsOrigins")}
              hint="Origins allowed to call Hydra's token endpoint from the browser."
            >
              <StringListInput
                id="cors"
                value={field.value ?? []}
                onChange={field.onChange}
                placeholder="https://app.example.com"
                validate={(v) => checkCorsOrigin(v, environment).reason ?? null}
              />
            </Field>
          )}
        />
      )}

      <Controller
        control={control}
        name="oauth.scopes"
        render={({ field }) => {
          const value: string[] = field.value ?? [];
          const toggle = (name: string, on: boolean) => field.onChange(on ? [...value, name] : value.filter((s) => s !== name));
          return (
            <Field label="Allowed scopes" error={e("oauth.scopes")} hint="The scopes this client may request. Defined under Scopes & APIs.">
              <div className="grid gap-4 rounded-lg border p-4 md:grid-cols-2">
                {userFacing && (
                  <div className="grid content-start gap-2">
                    <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Identity</div>
                    {identityScopes.map((s) => (
                      <Label key={s.id} className="flex items-start gap-2 font-normal">
                        <Checkbox checked={value.includes(s.name)} onCheckedChange={(c) => toggle(s.name, !!c)} className="mt-0.5" />
                        <span>
                          <span className="font-mono text-xs">{s.name}</span>
                          <span className="block text-xs text-muted-foreground">{s.displayName}</span>
                        </span>
                      </Label>
                    ))}
                  </div>
                )}
                <div className="grid content-start gap-2">
                  <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">API resources</div>
                  {resourceScopes.length === 0 && <p className="text-xs text-muted-foreground">No resource scopes defined.</p>}
                  {resourceScopes.map((s) => (
                    <Label key={s.id} className="flex items-start gap-2 font-normal">
                      <Checkbox checked={value.includes(s.name)} onCheckedChange={(c) => toggle(s.name, !!c)} className="mt-0.5" />
                      <span>
                        <span className="font-mono text-xs">{s.name}</span>
                        <span className="block text-xs text-muted-foreground">
                          {s.displayName} · {s.apiResourceName}
                        </span>
                      </span>
                    </Label>
                  ))}
                </div>
              </div>
            </Field>
          );
        }}
      />

      <Controller
        control={control}
        name="oauth.audiences"
        render={({ field }) => {
          const value: string[] = field.value ?? [];
          return (
            <Field
              label="Allowed audiences"
              error={e("oauth.audiences")}
              hint="API resources this client may request access tokens for (Hydra client audience)."
            >
              <div className="grid gap-2 sm:grid-cols-2">
                {(resources.data ?? []).map((r) => (
                  <Label key={r.id} className={cn("flex items-start gap-2 rounded-md border p-3 font-normal", !r.enabled && "opacity-60")}>
                    <Checkbox
                      checked={value.includes(r.id)}
                      disabled={!r.enabled}
                      onCheckedChange={(c) => field.onChange(c ? [...value, r.id] : value.filter((x) => x !== r.id))}
                      className="mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block text-sm">{r.name}</span>
                      <span className="block break-all font-mono text-xs text-muted-foreground">{r.audience}</span>
                    </span>
                  </Label>
                ))}
              </div>
            </Field>
          );
        }}
      />

      {userFacing && (
        <div className="grid gap-4 md:grid-cols-2">
          <Controller
            control={control}
            name="oauth.requireConsent"
            render={({ field }) => (
              <Label className="flex items-start justify-between gap-4 rounded-lg border p-4 font-normal">
                <span>
                  <span className="block font-medium">Require user consent</span>
                  <span className="block text-xs text-muted-foreground">
                    Turn off only for first-party applications (Hydra skip_consent).
                  </span>
                </span>
                <Switch checked={!!field.value} onCheckedChange={field.onChange} />
              </Label>
            )}
          />
          <Controller
            control={control}
            name="oauth.requirePkce"
            render={({ field }) => (
              <Label className="flex items-start justify-between gap-4 rounded-lg border p-4 font-normal">
                <span>
                  <span className="block font-medium">Require PKCE (S256)</span>
                  <span className="block text-xs text-muted-foreground">
                    {profile.pkce === "always"
                      ? "Always required for public clients."
                      : "Enforced by the Thermis login app for this confidential client."}
                  </span>
                </span>
                <Switch checked={!!field.value} disabled={profile.pkce === "always"} onCheckedChange={field.onChange} />
              </Label>
            )}
          />
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────── Step 3 ───────────────────────────────

export function ProvidersSection({ form }: { form: AppForm }) {
  const { control, formState } = form;
  const type = useWatch({ control, name: "general.type" });
  const providers = useProviders();
  const selected = useWatch({ control, name: "identityProviders.providerIds" }) ?? [];
  const def = useWatch({ control, name: "identityProviders.defaultProviderId" });
  const fallback = useWatch({ control, name: "identityProviders.unknownDomainProviderId" });
  if (type === "M2M") {
    return (
      <Hint>
        Machine-to-machine applications authenticate with their own credentials and never sign users in, so no identity provider is
        assigned.
      </Hint>
    );
  }
  const available = (providers.data ?? []).filter((p) => p.status !== "DISABLED");
  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted-foreground">
        Users of this application can sign in with any of the selected providers. Only active providers are shown on the sign-in page.
      </p>
      {errAt(formState.errors, "identityProviders.providerIds") && (
        <p className="text-sm text-destructive" role="alert">
          {errAt(formState.errors, "identityProviders.providerIds")}
        </p>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        {available.map((p) => {
          const on = selected.includes(p.id);
          return (
            <div key={p.id} className={cn("flex items-start gap-3 rounded-lg border p-4", on && "border-primary bg-primary/5")}>
              <Checkbox
                id={`idp-${p.id}`}
                checked={on}
                onCheckedChange={(c) => {
                  const next = toggleProvider(
                    { providerIds: selected, defaultProviderId: def, unknownDomainProviderId: fallback },
                    p.id,
                    !!c,
                  );
                  form.setValue("identityProviders.providerIds", next.providerIds, { shouldValidate: formState.isSubmitted });
                  if (next.defaultProviderId !== def) form.setValue("identityProviders.defaultProviderId", next.defaultProviderId);
                  if (next.unknownDomainProviderId !== fallback)
                    form.setValue("identityProviders.unknownDomainProviderId", next.unknownDomainProviderId, { shouldDirty: true });
                }}
                className="mt-0.5"
              />
              <label htmlFor={`idp-${p.id}`} className="min-w-0 flex-1 cursor-pointer">
                <span className="flex flex-wrap items-center gap-2 font-medium">
                  {p.name} <StatusBadge status={p.status} />
                </span>
                <span className="block text-xs text-muted-foreground">
                  {PROVIDER_TYPE_LABELS[p.type]}
                  {p.tenant ? ` · ${p.tenant}` : ""}
                </span>
                {on && (
                  <span className="mt-2 flex items-center gap-2 text-xs">
                    <input
                      type="radio"
                      name="default-idp"
                      id={`def-${p.id}`}
                      checked={def === p.id}
                      onChange={() => form.setValue("identityProviders.defaultProviderId", p.id)}
                    />
                    <span>Default (highlighted on the sign-in page)</span>
                  </span>
                )}
              </label>
            </div>
          );
        })}
      </div>
      {available.length === 0 && <p className="text-sm text-muted-foreground">No identity providers configured yet.</p>}
      <Field
        label="Unknown e-mail domains go to"
        hint="E-mail addresses whose domain is not registered are sent to this provider."
        error={errAt(formState.errors, "identityProviders.unknownDomainProviderId")}
        className="max-w-md"
      >
        <Select
          value={fallback ?? NO_FALLBACK}
          onValueChange={(v) =>
            form.setValue("identityProviders.unknownDomainProviderId", v === NO_FALLBACK ? undefined : v, { shouldDirty: true })
          }
        >
          <SelectTrigger aria-label="Unknown e-mail domains go to">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_FALLBACK}>— (local accounts or error)</SelectItem>
            {unknownDomainCandidates(available, selected).map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    </div>
  );
}

/** Select value of "no unknown-domain provider" (Radix Select items cannot have an empty value). */
const NO_FALLBACK = "none";

// ─────────────────────────────── Step 4 ───────────────────────────────

function TtlInput({
  form,
  name,
  label,
  policyValue,
  limits,
}: {
  form: AppForm;
  name: "token.accessTokenTtl" | "token.idTokenTtl" | "token.refreshTokenTtl";
  label: string;
  policyValue?: number;
  limits: { min: number; max: number };
}) {
  const { control, formState } = form;
  return (
    <Controller
      control={control}
      name={name}
      render={({ field }) => (
        <Field
          label={label}
          htmlFor={name}
          error={errAt(formState.errors, name)}
          hint={`Policy default: ${formatDuration(policyValue)} · allowed ${formatDuration(limits.min)}–${formatDuration(limits.max)}`}
        >
          <div className="flex items-center gap-2">
            <Input
              id={name}
              type="number"
              min={Math.ceil(limits.min / 60)}
              max={Math.floor(limits.max / 60)}
              placeholder={policyValue ? String(policyValue / 60) : ""}
              value={field.value !== undefined ? field.value / 60 : ""}
              onChange={(ev) => field.onChange(ev.target.value === "" ? undefined : Math.round(Number(ev.target.value) * 60))}
            />
            <span className="text-sm text-muted-foreground">minutes</span>
          </div>
        </Field>
      )}
    />
  );
}

/** Value of custom claim `index`: free text for a static value, a profile claim for a user claim. */
function ClaimValue({ form, index }: { form: AppForm; index: number }) {
  // useWatch, not getValues: the input must switch as soon as the claim's source changes.
  const source = useWatch({ control: form.control, name: `token.claims.${index}.source` });
  return (
    <Controller
      control={form.control}
      name={`token.claims.${index}.value`}
      render={({ field }) =>
        source === "USER_CLAIM" ? (
          <Select value={field.value} onValueChange={field.onChange}>
            <SelectTrigger aria-label="Source user claim">
              <SelectValue placeholder="Profile claim" />
            </SelectTrigger>
            <SelectContent>
              {PROFILE_CLAIMS.map((c) => (
                <SelectItem key={c} value={c}>
                  {c}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input value={field.value} onChange={field.onChange} placeholder="value" />
        )
      }
    />
  );
}

export function TokenSection({ form }: { form: AppForm }) {
  const { control, formState, register } = form;
  const policies = useTokenPolicies();
  const policyId = useWatch({ control, name: "token.tokenPolicyId" });
  const type = useWatch({ control, name: "general.type" });
  const grants = useWatch({ control, name: "oauth.grantTypes" }) ?? [];
  const claims = useFieldArray({ control, name: "token.claims" });
  const policy = useMemo(
    () => (policies.data ?? []).find((p) => p.id === policyId) ?? (policies.data ?? []).find((p) => p.system),
    [policies.data, policyId],
  );
  const isM2M = type === "M2M";
  const e = (p: string) => errAt(formState.errors, p);
  return (
    <div className="grid gap-6">
      <Field label="Token policy" hint="Lifetimes come from the policy unless overridden below. Hydra stores them per client.">
        <Controller
          control={control}
          name="token.tokenPolicyId"
          render={({ field }) => (
            <Select value={field.value ?? policy?.id ?? ""} onValueChange={field.onChange}>
              <SelectTrigger aria-label="Token policy">
                <SelectValue placeholder="Default policy" />
              </SelectTrigger>
              <SelectContent>
                {(policies.data ?? []).map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name} — access {formatDuration(p.accessTokenTtl)}, refresh {formatDuration(p.refreshTokenTtl)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
      </Field>
      <div className="grid gap-5 md:grid-cols-3">
        <TtlInput
          form={form}
          name="token.accessTokenTtl"
          label="Access token lifetime"
          policyValue={isM2M ? policy?.clientCredentialsTtl : policy?.accessTokenTtl}
          limits={TTL_LIMITS.accessTokenTtl}
        />
        {!isM2M && (
          <TtlInput
            form={form}
            name="token.idTokenTtl"
            label="ID token lifetime"
            policyValue={policy?.idTokenTtl}
            limits={TTL_LIMITS.idTokenTtl}
          />
        )}
        {!isM2M && grants.includes("refresh_token") && (
          <TtlInput
            form={form}
            name="token.refreshTokenTtl"
            label="Refresh token lifetime"
            policyValue={policy?.refreshTokenTtl}
            limits={TTL_LIMITS.refreshTokenTtl}
          />
        )}
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Field
          label="Access token format"
          hint="Opaque tokens are validated by introspection; JWT tokens can be validated offline against the JWKS but cannot be revoked before expiry."
        >
          <Controller
            control={control}
            name="token.accessTokenStrategy"
            render={({ field }) => (
              <Select value={field.value ?? policy?.accessTokenStrategy ?? "opaque"} onValueChange={field.onChange}>
                <SelectTrigger aria-label="Access token format">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ACCESS_TOKEN_STRATEGIES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {s === "jwt" ? "JWT" : "Opaque"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
        </Field>
        {grants.includes("refresh_token") && (
          <Controller
            control={control}
            name="token.issueRefreshToken"
            render={({ field }) => (
              <Label className="flex items-start justify-between gap-4 rounded-lg border p-4 font-normal">
                <span>
                  <span className="block font-medium">Issue refresh tokens</span>
                  <span className="block text-xs text-muted-foreground">
                    Hydra always rotates refresh tokens on use. Within 30 seconds the old token may be used once more (a retry); any other
                    reuse revokes the session. The grace period is a global Hydra setting.
                  </span>
                </span>
                <Switch checked={field.value ?? policy?.issueRefreshToken ?? true} onCheckedChange={field.onChange} />
              </Label>
            )}
          />
        )}
      </div>

      <div className="grid gap-3">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-medium">Custom token claims</div>
            <p className="text-xs text-muted-foreground">
              {isM2M
                ? "Added to access tokens by the Hydra token hook."
                : "Added at consent by the Thermis login app. User claims are copied from the mapped user profile."}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => claims.append({ claimName: "", source: "STATIC", value: "", target: isM2M ? "ACCESS_TOKEN" : "BOTH" })}
          >
            <Plus className="size-4" /> Add claim
          </Button>
        </div>
        {claims.fields.length === 0 && (
          <p className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">No custom claims.</p>
        )}
        {claims.fields.map((f, i) => (
          <div key={f.id} className="grid items-start gap-3 rounded-lg border p-3 md:grid-cols-[1fr_150px_1fr_160px_auto]">
            <Field label="Claim name" htmlFor={`claim-${i}`} error={e(`token.claims.${i}.claimName`)}>
              <Input id={`claim-${i}`} {...register(`token.claims.${i}.claimName`)} placeholder="tenant" className="font-mono text-xs" />
            </Field>
            <Field label="Source" error={e(`token.claims.${i}.source`)}>
              <Controller
                control={control}
                name={`token.claims.${i}.source`}
                render={({ field }) => (
                  <Select
                    value={field.value}
                    onValueChange={(v) => {
                      field.onChange(v);
                      // A static value is not a profile claim name, and the other way round.
                      form.setValue(`token.claims.${i}.value`, "");
                    }}
                  >
                    <SelectTrigger aria-label="Claim source">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CLAIM_SOURCES.filter((s) => !isM2M || s === "STATIC").map((s) => (
                        <SelectItem key={s} value={s}>
                          {s === "STATIC" ? "Static value" : "User claim"}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </Field>
            <Field label="Value" error={e(`token.claims.${i}.value`)}>
              <ClaimValue form={form} index={i} />
            </Field>
            <Field label="Token" error={e(`token.claims.${i}.target`)}>
              <Controller
                control={control}
                name={`token.claims.${i}.target`}
                render={({ field }) => (
                  <Select value={field.value ?? "BOTH"} onValueChange={field.onChange}>
                    <SelectTrigger aria-label="Target token">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CLAIM_TARGETS.filter((t) => !isM2M || t === "ACCESS_TOKEN").map((t) => (
                        <SelectItem key={t} value={t}>
                          {humanize(t.toLowerCase())}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </Field>
            <Button type="button" variant="ghost" size="icon" className="mt-6" aria-label="Remove claim" onClick={() => claims.remove(i)}>
              <Trash2 className="size-4" />
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}
