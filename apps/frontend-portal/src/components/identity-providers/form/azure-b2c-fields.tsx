"use client";

import { Field } from "@/components/common/form";
import { Input } from "@/components/ui/input";
import { fieldError, type ProviderFormApi } from "./form-utils";

/** Azure AD B2C: one provider per policy (user flow). */
export function AzureB2cFields({ form }: { form: ProviderFormApi }) {
  const { register } = form;
  const e = (p: string) => fieldError(form, p);
  return (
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
  );
}
