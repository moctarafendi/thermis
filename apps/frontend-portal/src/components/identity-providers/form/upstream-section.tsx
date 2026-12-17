"use client";

import { Controller, useWatch } from "react-hook-form";
import { Loader2, Radar } from "lucide-react";
import { PROVIDER_TYPE_LABELS, type ProviderDiscoveryDto } from "@thermis/shared";
import { Field, StringListInput } from "@/components/common/form";
import { KeyValue, StatusBadge } from "@/components/common/page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AzureB2cFields } from "./azure-b2c-fields";
import { CheckList } from "./check-list";
import { EntraIdFields } from "./entra-id-fields";
import { ExternalIdFields } from "./external-id-fields";
import { fieldError, type ProviderFormApi } from "./form-utils";
import { GenericOidcFields } from "./generic-oidc-fields";

/**
 * Connection to the upstream provider: the type's own fields, then what every OpenID provider needs
 * (client ID, secret, scopes) and the result of the last discovery. Not shown for local accounts.
 */
export function UpstreamSection({
  form,
  mode,
  hasStoredSecret,
  callbackUrl,
  discovery,
  discovering,
  busy,
  onDiscover,
}: {
  form: ProviderFormApi;
  mode: "create" | "edit";
  hasStoredSecret?: boolean;
  callbackUrl?: string;
  discovery: ProviderDiscoveryDto | null;
  discovering: boolean;
  /** Another request (discovery or connection test) is running. */
  busy: boolean;
  onDiscover: () => void;
}) {
  const { control, register } = form;
  const type = useWatch({ control, name: "type" });
  const oidcMode = useWatch({ control, name: "mode" as never }) as unknown as "discovery" | "manual" | undefined;
  const e = (p: string) => fieldError(form, p);
  if (type === "LOCAL") return null;
  return (
    <section className="grid gap-5 rounded-lg border bg-card p-5">
      <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
        <h2 className="font-medium">
          {type === "GENERIC_OIDC" ? "OpenID Connect configuration" : `${PROVIDER_TYPE_LABELS[type]} configuration`}
        </h2>
        {(type !== "GENERIC_OIDC" || oidcMode !== "manual") && (
          <Button type="button" variant="outline" size="sm" onClick={onDiscover} disabled={busy}>
            {discovering ? <Loader2 className="size-4 animate-spin" /> : <Radar className="size-4" />} Discover metadata
          </Button>
        )}
      </div>

      {type === "ENTRA_ID" && <EntraIdFields form={form} />}
      {type === "AZURE_AD_B2C" && <AzureB2cFields form={form} />}
      {type === "ENTRA_EXTERNAL_ID" && <ExternalIdFields form={form} />}
      {type === "GENERIC_OIDC" && <GenericOidcFields form={form} />}

      <div className="grid gap-5 md:grid-cols-2">
        <Field label="Client ID" htmlFor="cid" required error={e("clientId")} hint="Application (client) ID registered at the provider.">
          <Input id="cid" {...register("clientId" as never)} className="font-mono text-xs" autoComplete="off" />
        </Field>
        <Field
          label="Client secret"
          htmlFor="csecret"
          error={e("clientSecret")}
          hint={
            mode === "edit" && hasStoredSecret
              ? "Stored encrypted. Leave blank to keep the current secret."
              : "Stored encrypted; never displayed again."
          }
        >
          <Input
            id="csecret"
            type="password"
            autoComplete="new-password"
            // Blank = keep the stored secret. Without setValueAs the empty input would be sent as ""
            // (react-hook-form reads it from the DOM) and the schema rejects an empty secret.
            {...register("clientSecret" as never, { setValueAs: (v: string) => (v === "" ? undefined : v) })}
            placeholder={mode === "edit" && hasStoredSecret ? "••••••••  (unchanged)" : ""}
          />
        </Field>
      </div>
      <Controller
        control={control}
        name={"scopes" as never}
        render={({ field }) => (
          <Field
            label="Scopes"
            htmlFor="scopes"
            error={e("scopes")}
            hint="Requested from the upstream provider. Response type is always 'code'."
          >
            <StringListInput id="scopes" value={(field.value as string[]) ?? []} onChange={field.onChange} placeholder="openid" />
          </Field>
        )}
      />
      {callbackUrl && <KeyValue items={[{ label: "Callback (redirect) URL", value: callbackUrl, copy: callbackUrl, mono: true }]} />}

      {discovery && (
        <div className="grid gap-3">
          <div className="text-sm font-medium">
            Discovery result{" "}
            {discovery.metadata ? <StatusBadge status="HEALTHY" label="Valid" /> : <StatusBadge status="UNHEALTHY" label="Rejected" />}
          </div>
          <CheckList checks={discovery.checks} />
          {discovery.metadata && (
            <KeyValue
              items={[
                { label: "Authority", value: discovery.authority, mono: true },
                { label: "Issuer", value: discovery.metadata.issuer, mono: true },
                { label: "Authorization endpoint", value: discovery.metadata.authorizationEndpoint, mono: true },
                { label: "Token endpoint", value: discovery.metadata.tokenEndpoint, mono: true },
                { label: "UserInfo endpoint", value: discovery.metadata.userinfoEndpoint ?? "—", mono: true },
                { label: "JWKS URI", value: discovery.metadata.jwksUri, mono: true },
              ]}
            />
          )}
        </div>
      )}
    </section>
  );
}
