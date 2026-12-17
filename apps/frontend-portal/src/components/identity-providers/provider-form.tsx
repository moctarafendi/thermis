"use client";

// The identity provider form (create and edit). One file per part under ./form, one per provider
// type for the upstream settings; the rules (blank settings, discovery request) are in lib/provider-rules.ts.
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, Radar } from "lucide-react";
import { toast } from "sonner";
import {
  identityProviderInputSchema,
  type IdentityProviderInput,
  type IdentityProviderType,
  type ProviderDiscoveryDto,
  type ProviderHealthResult,
} from "@thermis/shared";
import { StatusBadge } from "@/components/common/page";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ApiError, errorMessage } from "@/lib/api";
import { useDiscoverProvider, useTestProviderSettings } from "@/lib/mutations/identity-providers";
import { blankProvider, discoveryRequest } from "@/lib/provider-rules";
import { CheckList } from "./form/check-list";
import { ClaimMappingsSection } from "./form/claim-mappings-section";
import { GeneralSection } from "./form/general-section";
import { TypePicker } from "./form/type-picker";
import { UpstreamSection } from "./form/upstream-section";

interface Props {
  initial: IdentityProviderInput;
  mode: "create" | "edit";
  hasStoredSecret?: boolean;
  submitLabel: string;
  onSubmit: (values: IdentityProviderInput) => Promise<void>;
  callbackUrl?: string;
}

export function ProviderForm({ initial, mode, hasStoredSecret, submitLabel, onSubmit, callbackUrl }: Props) {
  const form = useForm<IdentityProviderInput>({ resolver: zodResolver(identityProviderInputSchema) as never, defaultValues: initial });
  const { control, formState, reset, getValues, setError } = form;
  const type = useWatch({ control, name: "type" }) as IdentityProviderType;
  const discoverMetadata = useDiscoverProvider();
  const testSettings = useTestProviderSettings();
  const [discovery, setDiscovery] = useState<ProviderDiscoveryDto | null>(null);
  const [test, setTest] = useState<ProviderHealthResult | null>(null);
  const [busy, setBusy] = useState<"discover" | "test" | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const oidc = type !== "LOCAL";

  /** Another type starts from that type's blank settings; the name typed so far is kept. */
  function changeType(t: IdentityProviderType) {
    const name = getValues("name");
    reset({ ...blankProvider(t), ...(name ? { name } : {}) } as IdentityProviderInput);
    setDiscovery(null);
    setTest(null);
  }

  async function discover() {
    const values = getValues();
    const body = discoveryRequest(values);
    if (!body) return;
    setBusy("discover");
    setDiscovery(null);
    try {
      const res = await discoverMetadata.mutateAsync(body);
      setDiscovery(res);
      if (res.metadata && values.type === "GENERIC_OIDC" && !values.issuer) form.setValue("issuer" as never, res.metadata.issuer as never);
    } catch (err) {
      if (err instanceof ApiError) err.details.forEach((d) => setError(d.path as never, { message: d.message }));
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const runTest = form.handleSubmit(async (values) => {
    setBusy("test");
    setTest(null);
    try {
      setTest(await testSettings.mutateAsync(values));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  });

  const submit = form.handleSubmit(async (values) => {
    setSubmitError(null);
    try {
      await onSubmit(values);
    } catch (err) {
      if (err instanceof ApiError) err.details.forEach((d) => setError(d.path as never, { message: d.message }));
      setSubmitError(errorMessage(err));
    }
  });

  return (
    <form
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
      noValidate
      className="grid gap-6"
    >
      <TypePicker form={form} disabled={mode === "edit"} onTypeChange={changeType} />
      <GeneralSection form={form} />
      <UpstreamSection
        form={form}
        mode={mode}
        hasStoredSecret={hasStoredSecret}
        callbackUrl={callbackUrl}
        discovery={discovery}
        discovering={busy === "discover"}
        busy={busy !== null}
        onDiscover={() => void discover()}
      />
      <ClaimMappingsSection form={form} />

      {test && (
        <section className="grid gap-3 rounded-lg border bg-card p-5">
          <div className="flex items-center gap-2 font-medium">
            Connection test <StatusBadge status={test.status} />{" "}
            <span className="text-xs font-normal text-muted-foreground">{test.durationMs} ms</span>
          </div>
          <CheckList checks={test.checks} />
        </section>
      )}
      {submitError && (
        <Alert variant="destructive">
          <AlertDescription>{submitError}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        {oidc && (
          <Button type="button" variant="outline" onClick={() => void runTest()} disabled={busy !== null}>
            {busy === "test" ? <Loader2 className="size-4 animate-spin" /> : <Radar className="size-4" />} Test connection
          </Button>
        )}
        <Button type="submit" disabled={formState.isSubmitting}>
          {formState.isSubmitting && <Loader2 className="size-4 animate-spin" />} {submitLabel}
        </Button>
      </div>
    </form>
  );
}
