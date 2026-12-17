"use client";

import { useRef } from "react";
import { Controller, useFieldArray, useWatch } from "react-hook-form";
import { Info, Plus, Trash2, Upload } from "lucide-react";
import { SAML_ATTRIBUTE_CLAIMS, SAML_NAMEID_FORMATS, SAML_NAMEID_FORMAT_LABELS, type SamlApplicationDetail } from "@thermis/shared";
import { Field, errAt } from "@/components/common/form";
import { KeyValue } from "@/components/common/page";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { AppForm } from "./application-form";

export { emptySamlSettings } from "@/lib/application-rules";

/** What to give the service provider: our IdP metadata and endpoints. */
export function SamlIdpInfo({ idp }: { idp: SamlApplicationDetail["idp"] }) {
  if (!idp) {
    return (
      <Alert variant="destructive">
        <AlertTitle>SAML bridge not configured</AlertTitle>
        <AlertDescription>
          Set SAML_BRIDGE_PUBLIC_URL and SAML_BRIDGE_JWKS_URI in the API to show the identity provider details.
        </AlertDescription>
      </Alert>
    );
  }
  const row = (label: string, value: string) => ({ label, value, copy: value, mono: true });
  return (
    <KeyValue
      items={[row("IdP metadata URL", idp.metadataUrl), row("IdP entity ID", idp.entityId), row("Single sign-on URL", idp.ssoUrl)]}
    />
  );
}

/** Service provider settings read from the stored metadata (detail view). */
export function SamlSpSummary({ saml }: { saml: SamlApplicationDetail }) {
  return (
    <KeyValue
      items={[
        { label: "SP entity ID", value: saml.entityId, copy: saml.entityId, mono: true },
        { label: "Assertion consumer service", value: saml.acsUrl, copy: saml.acsUrl, mono: true },
        { label: "NameID", value: SAML_NAMEID_FORMAT_LABELS[saml.nameIdFormat] },
        { label: "Signed requests", value: saml.requireSignedAuthnRequests ? "Required" : "Not required" },
        {
          label: "Response signing",
          value: saml.signResponse ? "Response and assertion" : saml.spWantsAssertionsSigned ? "Assertion" : "Response",
        },
        {
          label: "SP metadata",
          value: `${saml.spSigningCertificates} signing certificate(s) · ${saml.spSignsAuthnRequests ? "SP signs its requests" : "SP does not declare signed requests"}`,
        },
      ]}
    />
  );
}

export function SamlSection({ form, idp }: { form: AppForm; idp?: SamlApplicationDetail["idp"] }) {
  const { control, formState, register, setValue } = form;
  const e = (p: string) => errAt(formState.errors, p);
  const attributes = useFieldArray({ control, name: "saml.attributes" as never });
  const metadata = useWatch({ control, name: "saml.metadataXml" }) ?? "";
  const file = useRef<HTMLInputElement>(null);
  const entityId = /entityID="([^"]+)"/.exec(metadata)?.[1];

  return (
    <div className="grid gap-6">
      <Alert className="border-dashed bg-muted/30">
        <Info className="size-4" />
        <AlertDescription className="text-xs">
          SAML applications sign in through the Thermis SAML bridge. Users authenticate with the identity providers assigned in the next
          step; the bridge sends the application a signed SAML response. The OAuth client between the bridge and Thermis is created and
          managed automatically.
        </AlertDescription>
      </Alert>

      {idp !== undefined && (
        <div className="grid gap-2">
          <div className="text-sm font-medium">Give the service provider</div>
          <SamlIdpInfo idp={idp} />
        </div>
      )}

      <Field
        label="Service provider metadata"
        htmlFor="saml-metadata"
        required
        error={e("saml.metadataXml")}
        hint={entityId ? `Entity ID: ${entityId}` : "Paste the SP metadata XML (from the application's SSO settings) or upload the file."}
      >
        <div className="grid gap-2">
          <Textarea
            id="saml-metadata"
            rows={8}
            className="font-mono text-xs"
            placeholder='<md:EntityDescriptor entityID="https://app.example.com/saml" …>'
            {...register("saml.metadataXml")}
          />
          <div>
            <input
              ref={file}
              type="file"
              accept=".xml,application/xml,text/xml,application/samlmetadata+xml"
              className="hidden"
              onChange={async (ev) => {
                const f = ev.target.files?.[0];
                if (!f) return;
                setValue("saml.metadataXml", await f.text(), { shouldDirty: true, shouldValidate: formState.isSubmitted });
                ev.target.value = "";
              }}
            />
            <Button type="button" variant="outline" size="sm" onClick={() => file.current?.click()}>
              <Upload className="size-4" /> Upload metadata file
            </Button>
          </div>
        </div>
      </Field>

      <Field label="NameID format" error={e("saml.nameIdFormat")} hint="How the user is identified to the application.">
        <Controller
          control={control}
          name="saml.nameIdFormat"
          render={({ field }) => (
            <Select value={field.value ?? "emailAddress"} onValueChange={field.onChange}>
              <SelectTrigger aria-label="NameID format">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SAML_NAMEID_FORMATS.map((f) => (
                  <SelectItem key={f} value={f}>
                    {SAML_NAMEID_FORMAT_LABELS[f]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
      </Field>

      <div className="grid gap-3">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-medium">Attributes</div>
            <p className="text-xs text-muted-foreground">
              SAML attributes sent to the application, filled from the user&apos;s profile. Missing values are left out.
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => attributes.append({ name: "", claim: "email" } as never)}>
            <Plus className="size-4" /> Add attribute
          </Button>
        </div>
        {errAt(formState.errors, "saml.attributes") && (
          <p className="text-sm text-destructive" role="alert">
            {errAt(formState.errors, "saml.attributes")}
          </p>
        )}
        {attributes.fields.length === 0 && (
          <p className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
            No attributes: only the NameID is sent.
          </p>
        )}
        {attributes.fields.map((f, i) => (
          <div key={f.id} className="grid items-start gap-3 rounded-lg border p-3 md:grid-cols-[1fr_220px_auto]">
            <Field label="SAML attribute name" htmlFor={`attr-${i}`} error={e(`saml.attributes.${i}.name`)}>
              <Input
                id={`attr-${i}`}
                {...register(`saml.attributes.${i}.name` as const)}
                placeholder="email or http://schemas.xmlsoap.org/…/emailaddress"
                className="font-mono text-xs"
              />
            </Field>
            <Field label="Value from" error={e(`saml.attributes.${i}.claim`)}>
              <Controller
                control={control}
                name={`saml.attributes.${i}.claim` as const}
                render={({ field }) => (
                  <Select value={field.value} onValueChange={field.onChange}>
                    <SelectTrigger aria-label="User claim">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SAML_ATTRIBUTE_CLAIMS.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </Field>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="mt-6"
              aria-label="Remove attribute"
              onClick={() => attributes.remove(i)}
            >
              <Trash2 className="size-4" />
            </Button>
          </div>
        ))}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Controller
          control={control}
          name="saml.requireSignedAuthnRequests"
          render={({ field }) => (
            <Label className="flex items-start justify-between gap-4 rounded-lg border p-4 font-normal">
              <span>
                <span className="block font-medium">Require signed requests</span>
                <span className="block text-xs text-muted-foreground">
                  Reject AuthnRequests not signed with a certificate from the SP metadata. Turn off only if the application cannot sign.
                </span>
              </span>
              <Switch checked={field.value ?? true} onCheckedChange={field.onChange} />
            </Label>
          )}
        />
        <Controller
          control={control}
          name="saml.signResponse"
          render={({ field }) => (
            <Label className="flex items-start justify-between gap-4 rounded-lg border p-4 font-normal">
              <span>
                <span className="block font-medium">Sign the whole response</span>
                <span className="block text-xs text-muted-foreground">
                  Sign the SAML Response as well as the assertion. Most applications accept both.
                </span>
              </span>
              <Switch checked={field.value ?? true} onCheckedChange={field.onChange} />
            </Label>
          )}
        />
      </div>
    </div>
  );
}
