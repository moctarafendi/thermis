"use client";

import { Controller } from "react-hook-form";
import { PROVIDER_TYPE_LABELS, PROVIDER_TYPES, type IdentityProviderType } from "@thermis/shared";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import type { ProviderFormApi } from "./form-utils";

const TYPE_HELP: Record<IdentityProviderType, string> = {
  ENTRA_ID: "Workforce sign-in with a Microsoft Entra ID tenant (single or allow-listed multi-tenant).",
  AZURE_AD_B2C: "An existing Azure AD B2C tenant. Configure one provider per policy / user flow.",
  ENTRA_EXTERNAL_ID: "Customer identity on Microsoft Entra External ID (ciamlogin.com).",
  GENERIC_OIDC: "Any standards-compliant OpenID Provider, via discovery or manual endpoints.",
  LOCAL: "Built-in accounts managed in Thermis (bootstrap and break-glass access).",
};

/** The type cannot change once the provider exists (`disabled` in edit mode). */
export function TypePicker({
  form,
  disabled,
  onTypeChange,
}: {
  form: ProviderFormApi;
  disabled: boolean;
  onTypeChange: (type: IdentityProviderType) => void;
}) {
  return (
    <section className="rounded-lg border bg-card p-5">
      <h2 className="mb-4 font-medium">Provider type</h2>
      <Controller
        control={form.control}
        name="type"
        render={({ field }) => (
          <RadioGroup
            value={field.value}
            disabled={disabled}
            onValueChange={(v) => onTypeChange(v as IdentityProviderType)}
            className="grid gap-3 md:grid-cols-2 xl:grid-cols-3"
          >
            {PROVIDER_TYPES.map((t) => (
              <Label
                key={t}
                htmlFor={`pt-${t}`}
                className={cn(
                  "flex cursor-pointer items-start gap-3 rounded-lg border p-4 font-normal has-[:checked]:border-primary has-[:checked]:bg-primary/5",
                  disabled && "cursor-not-allowed opacity-70",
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
  );
}
