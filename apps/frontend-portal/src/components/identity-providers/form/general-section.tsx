"use client";

import { Controller, useWatch } from "react-hook-form";
import { PROVIDER_STATUSES } from "@thermis/shared";
import { Field } from "@/components/common/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { humanize } from "@/lib/format";
import { fieldError, type ProviderFormApi } from "./form-utils";

/** Name, status and sign-in page settings; for upstream providers also the e-mail-first settings. */
export function GeneralSection({ form }: { form: ProviderFormApi }) {
  const { control, register } = form;
  const type = useWatch({ control, name: "type" });
  const e = (p: string) => fieldError(form, p);
  return (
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
      {type !== "LOCAL" && (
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
                      Queries Microsoft Graph with this provider&apos;s client credentials. The app registration needs the Graph application
                      permission User.Read.All with admin consent. If Graph cannot be reached, sign-in continues.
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
  );
}
