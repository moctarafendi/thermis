"use client";

import { useWatch } from "react-hook-form";
import { PROVIDER_TYPE_LABELS } from "@thermis/shared";
import { Field, errAt } from "@/components/common/form";
import { StatusBadge } from "@/components/common/page";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toggleProvider, unknownDomainCandidates } from "@/lib/application-rules";
import { useProviders } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { Hint, type AppForm } from "./form-utils";

export function ProvidersSection({ form, isAdminPortal = false }: { form: AppForm; isAdminPortal?: boolean }) {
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
  // Local accounts are offered on the admin portal only. An application that still has them (e.g. with
  // THERMIS_AUTO_SEED=false) shows them while selected, so they can be unchecked and the form saved.
  const available = (providers.data ?? []).filter(
    (p) => p.status !== "DISABLED" && (isAdminPortal || p.type !== "LOCAL" || selected.includes(p.id)),
  );
  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted-foreground">
        Users of this application can sign in with any of the selected providers. Only active providers are shown on the sign-in page.
      </p>
      {!isAdminPortal && <p className="text-sm text-muted-foreground">Local accounts sign in to the admin portal only.</p>}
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
            <SelectItem value={NO_FALLBACK}>{isAdminPortal ? "— (local accounts or error)" : "— (refuse)"}</SelectItem>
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
