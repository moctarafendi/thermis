"use client";

import { Controller, useFieldArray, useWatch } from "react-hook-form";
import { Plus, Trash2 } from "lucide-react";
import { PROFILE_CLAIMS } from "@thermis/shared";
import { Field } from "@/components/common/form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { fieldError, type ProviderFormApi } from "./form-utils";

/** Which upstream claim fills each Thermis profile claim. Not shown for local accounts. */
export function ClaimMappingsSection({ form }: { form: ProviderFormApi }) {
  const { control, register } = form;
  const type = useWatch({ control, name: "type" });
  const mappings = useFieldArray({ control, name: "claimMappings" });
  const e = (p: string) => fieldError(form, p);
  if (type === "LOCAL") return null;
  return (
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
          <Button type="button" variant="ghost" size="icon" className="mt-6" aria-label="Remove mapping" onClick={() => mappings.remove(i)}>
            <Trash2 className="size-4" />
          </Button>
        </div>
      ))}
    </section>
  );
}
