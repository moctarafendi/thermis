"use client";

import { Controller } from "react-hook-form";
import { APPLICATION_PROFILES, APPLICATION_TYPE_LABELS, APPLICATION_TYPES, ENVIRONMENTS, type ApplicationType } from "@thermis/shared";
import { Field, errAt } from "@/components/common/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { humanize } from "@/lib/format";
import { applyTypeChange } from "@/lib/application-rules";
import { cn } from "@/lib/utils";
import type { AppForm } from "./form-utils";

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
