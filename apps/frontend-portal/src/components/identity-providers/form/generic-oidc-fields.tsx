"use client";

import { Controller, useWatch } from "react-hook-form";
import { Field } from "@/components/common/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { fieldError, type ProviderFormApi } from "./form-utils";

/** Any OpenID Provider: discovery (.well-known) or manually entered endpoints. */
export function GenericOidcFields({ form }: { form: ProviderFormApi }) {
  const { control, register } = form;
  const mode = useWatch({ control, name: "mode" as never }) as unknown as "discovery" | "manual" | undefined;
  const e = (p: string) => fieldError(form, p);
  return (
    <>
      <Controller
        control={control}
        name={"mode" as never}
        render={({ field }) => (
          <RadioGroup value={field.value as string} onValueChange={field.onChange} className="flex gap-6">
            <Label className="flex items-center gap-2 font-normal">
              <RadioGroupItem value="discovery" /> Discovery (.well-known)
            </Label>
            <Label className="flex items-center gap-2 font-normal">
              <RadioGroupItem value="manual" /> Manual endpoints
            </Label>
          </RadioGroup>
        )}
      />
      <div className="grid gap-5 md:grid-cols-2">
        <Field label="Issuer URL" htmlFor="issuer" error={e("issuer")} required={mode === "manual"}>
          <Input id="issuer" {...register("issuer" as never)} placeholder="https://idp.example.com" />
        </Field>
        {mode !== "manual" && (
          <Field
            label="Discovery URL"
            htmlFor="disc"
            error={e("discoveryUrl")}
            hint="Defaults to {issuer}/.well-known/openid-configuration"
          >
            <Input id="disc" {...register("discoveryUrl" as never)} />
          </Field>
        )}
      </div>
      {mode === "manual" && (
        <div className="grid gap-5 md:grid-cols-2">
          <Field label="Authorization endpoint" htmlFor="authz" required error={e("authorizationEndpoint")}>
            <Input id="authz" {...register("authorizationEndpoint" as never)} />
          </Field>
          <Field label="Token endpoint" htmlFor="tokenep" required error={e("tokenEndpoint")}>
            <Input id="tokenep" {...register("tokenEndpoint" as never)} />
          </Field>
          <Field label="JWKS URI" htmlFor="jwks" required error={e("jwksUri")}>
            <Input id="jwks" {...register("jwksUri" as never)} />
          </Field>
          <Field label="UserInfo endpoint" htmlFor="userinfo" error={e("userinfoEndpoint")}>
            <Input id="userinfo" {...register("userinfoEndpoint" as never)} />
          </Field>
          <Field label="End session endpoint" htmlFor="endsess" error={e("endSessionEndpoint")}>
            <Input id="endsess" {...register("endSessionEndpoint" as never)} />
          </Field>
        </div>
      )}
      <div className="grid gap-5 md:grid-cols-2">
        <Field label="Client authentication" error={e("tokenEndpointAuthMethod")}>
          <Controller
            control={control}
            name={"tokenEndpointAuthMethod" as never}
            render={({ field }) => (
              <Select value={field.value as string} onValueChange={field.onChange}>
                <SelectTrigger aria-label="Client authentication">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="client_secret_post">client_secret_post</SelectItem>
                  <SelectItem value="client_secret_basic">client_secret_basic</SelectItem>
                  <SelectItem value="none">none (public)</SelectItem>
                </SelectContent>
              </Select>
            )}
          />
        </Field>
        <Controller
          control={control}
          name={"usePkce" as never}
          render={({ field }) => (
            <Label className="flex items-center justify-between gap-4 rounded-lg border p-4 font-normal">
              <span className="font-medium">Use PKCE (S256) upstream</span>
              <Switch checked={!!field.value} onCheckedChange={field.onChange} />
            </Label>
          )}
        />
      </div>
    </>
  );
}
