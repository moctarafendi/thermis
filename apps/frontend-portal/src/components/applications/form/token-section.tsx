"use client";

import { useMemo } from "react";
import { Controller, useFieldArray, useWatch } from "react-hook-form";
import { Plus, Trash2 } from "lucide-react";
import { ACCESS_TOKEN_STRATEGIES, CLAIM_SOURCES, CLAIM_TARGETS, PROFILE_CLAIMS, TTL_LIMITS } from "@thermis/shared";
import { Field, errAt } from "@/components/common/form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { formatDuration, humanize } from "@/lib/format";
import { useTokenPolicies } from "@/lib/queries";
import type { AppForm } from "./form-utils";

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
