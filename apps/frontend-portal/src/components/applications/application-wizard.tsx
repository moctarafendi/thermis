"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Check, ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { applicationInputSchema, type ApplicationInput, type IssuedCredentials } from "@thermis/shared";
import { PageHeader, Section } from "@/components/common/page";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { useCreateApplication } from "@/lib/mutations/applications";
import { cn } from "@/lib/utils";
import {
  applyServerErrors,
  emptyApplication,
  GeneralSection,
  OAuthSection,
  ProvidersSection,
  STEP_FIELDS,
  TokenSection,
} from "./application-form";
import { EndpointList, SecretOnce } from "./credentials-panel";
import { SamlIdpInfo, SamlSection } from "./saml-section";

const OIDC_STEPS = [
  { key: "general", title: "General information", description: "Identify the application and its owner." },
  { key: "oauth", title: "OAuth 2.0 configuration", description: "Client authentication, grants, redirect URIs, scopes and audiences." },
  { key: "identityProviders", title: "Identity providers", description: "Which sign-in methods users of this application can use." },
  { key: "token", title: "Token configuration", description: "Lifetimes, refresh behaviour and custom claims." },
] as const;
// SAML applications: no OAuth/token steps (the bridge's client is managed by Thermis).
const SAML_STEPS = [
  OIDC_STEPS[0],
  { key: "saml", title: "SAML configuration", description: "Service provider metadata, NameID and attributes." },
  OIDC_STEPS[2],
] as const;

export function ApplicationWizard() {
  const router = useRouter();
  const create = useCreateApplication();
  const [step, setStep] = useState(0);
  const [result, setResult] = useState<IssuedCredentials | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const form = useForm<ApplicationInput>({
    resolver: zodResolver(applicationInputSchema) as never,
    defaultValues: emptyApplication(),
    mode: "onTouched",
  });
  const type = useWatch({ control: form.control, name: "general.type" });
  const STEPS: readonly { key: keyof typeof STEP_FIELDS; title: string; description: string }[] = type === "SAML" ? SAML_STEPS : OIDC_STEPS;

  async function next() {
    const key = STEPS[step]!.key;
    const ok = await form.trigger(STEP_FIELDS[key] as never);
    if (ok) setStep((s) => s + 1);
  }

  const submit = form.handleSubmit(
    async (values) => {
      setServerError(null);
      try {
        const res = await create.mutateAsync(values);
        setResult(res);
        toast.success(`${res.application.general.name} registered in Hydra`);
      } catch (err) {
        if (err instanceof ApiError && err.details.length) {
          applyServerErrors(form, err.details);
          const first = err.details[0]!.path.split(".")[0];
          const idx = STEPS.findIndex((s) => s.key === first);
          if (idx >= 0) setStep(idx);
        }
        setServerError(err instanceof Error ? err.message : "Registration failed");
      }
    },
    (errors) => {
      const idx = STEPS.findIndex((s) => s.key in errors);
      if (idx >= 0) setStep(idx);
    },
  );

  if (result && result.application.general.type === "SAML") {
    return (
      <>
        <PageHeader
          title="SAML application registered"
          description={`${result.application.general.name} can now sign in through the SAML bridge.`}
        />
        <div className="grid gap-6">
          <Section
            title="Configure the service provider"
            description="Enter these values in the application's SAML / SSO settings, or give it the metadata URL."
          >
            <SamlIdpInfo idp={result.application.saml?.idp ?? null} />
          </Section>
          <div className="flex gap-2">
            <Button onClick={() => router.push(`/applications/${result.application.id}`)}>Open application</Button>
            <Button variant="outline" asChild>
              <Link href="/applications">Back to applications</Link>
            </Button>
          </div>
        </div>
      </>
    );
  }

  if (result) {
    return (
      <>
        <PageHeader title="Application registered" description={`${result.application.general.name} was created in Hydra and is active.`} />
        <div className="grid gap-6">
          <Section title="Client credentials">
            <SecretOnce clientId={result.clientId} clientSecret={result.clientSecret} />
          </Section>
          <Section title="OpenID Connect endpoints" description="Configure your application with these values.">
            <EndpointList endpoints={result.endpoints} />
          </Section>
          <div className="flex gap-2">
            <Button onClick={() => router.push(`/applications/${result.application.id}`)}>
              {result.clientSecret ? "I have stored the secret — open application" : "Open application"}
            </Button>
            <Button variant="outline" asChild>
              <Link href="/applications">Back to applications</Link>
            </Button>
          </div>
        </div>
      </>
    );
  }

  const current = STEPS[step]!;
  return (
    <>
      <PageHeader
        title="Register application"
        description="Creates an OAuth 2.0 / OpenID Connect client in Ory Hydra."
        back={{ href: "/applications", label: "Applications" }}
      />
      <ol className={cn("mb-6 grid gap-2", STEPS.length === 3 ? "sm:grid-cols-3" : "sm:grid-cols-4")} aria-label="Registration steps">
        {STEPS.map((s, i) => (
          <li key={s.key}>
            <button
              type="button"
              disabled={i > step}
              onClick={() => i < step && setStep(i)}
              className={cn(
                "flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors",
                i === step && "border-primary bg-primary/5",
                i < step && "hover:bg-muted",
                i > step && "opacity-60",
              )}
              aria-current={i === step ? "step" : undefined}
            >
              <span
                className={cn(
                  "grid size-6 shrink-0 place-items-center rounded-full border text-xs font-medium",
                  i < step && "border-primary bg-primary text-primary-foreground",
                  i === step && "border-primary text-primary",
                )}
              >
                {i < step ? <Check className="size-3.5" /> : i + 1}
              </span>
              <span className="leading-tight">{s.title}</span>
            </button>
          </li>
        ))}
      </ol>
      <form onSubmit={(e) => e.preventDefault()} noValidate>
        <Section title={`Step ${step + 1}: ${current.title}`} description={current.description}>
          {current.key === "general" && <GeneralSection form={form} />}
          {current.key === "oauth" && <OAuthSection form={form} />}
          {current.key === "saml" && <SamlSection form={form} />}
          {current.key === "identityProviders" && <ProvidersSection form={form} />}
          {current.key === "token" && <TokenSection form={form} />}
        </Section>
        {serverError && (
          <Alert variant="destructive" className="mt-4">
            <AlertTitle>Registration failed</AlertTitle>
            <AlertDescription>{serverError}</AlertDescription>
          </Alert>
        )}
        <div className="mt-6 flex items-center justify-between">
          <Button type="button" variant="outline" onClick={() => setStep((s) => s - 1)} disabled={step === 0}>
            <ChevronLeft className="size-4" /> Back
          </Button>
          {step < STEPS.length - 1 ? (
            <Button type="button" onClick={next}>
              Continue <ChevronRight className="size-4" />
            </Button>
          ) : (
            <Button type="button" onClick={submit} disabled={form.formState.isSubmitting}>
              {form.formState.isSubmitting && <Loader2 className="size-4 animate-spin" />} Register application
            </Button>
          )}
        </div>
      </form>
    </>
  );
}
