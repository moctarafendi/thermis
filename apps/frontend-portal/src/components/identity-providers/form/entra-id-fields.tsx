"use client";

import { Controller, useWatch } from "react-hook-form";
import { ENTRA_CLOUD_INSTANCES } from "@thermis/shared";
import { Field, StringListInput } from "@/components/common/form";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { fieldError, type ProviderFormApi } from "./form-utils";

/** Microsoft Entra ID (workforce): tenant, cloud and tenancy; multi-tenant needs an allow-list. */
export function EntraIdFields({ form }: { form: ProviderFormApi }) {
  const { control, register } = form;
  const tenancy = useWatch({ control, name: "tenancy" as never }) as unknown as string | undefined;
  const e = (p: string) => fieldError(form, p);
  return (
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
  );
}
