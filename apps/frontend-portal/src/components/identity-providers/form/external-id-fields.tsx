"use client";

import { Field } from "@/components/common/form";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { fieldError, type ProviderFormApi } from "./form-utils";

/** Microsoft Entra External ID (customer identity on ciamlogin.com). */
export function ExternalIdFields({ form }: { form: ProviderFormApi }) {
  const { register } = form;
  const e = (p: string) => fieldError(form, p);
  return (
    <div className="grid gap-5 md:grid-cols-2">
      <Field label="Tenant subdomain" htmlFor="ciamsub" required error={e("tenantSubdomain")} hint="contoso for contoso.ciamlogin.com">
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
          External ID user flows are linked to the app registration in the tenant (not passed in the URL as with B2C). The issuer is taken
          from the tenant&apos;s metadata and enforced exactly at sign-in.
        </AlertDescription>
      </Alert>
    </div>
  );
}
