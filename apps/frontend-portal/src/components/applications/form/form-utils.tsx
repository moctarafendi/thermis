"use client";

import { type UseFormReturn } from "react-hook-form";
import { Info } from "lucide-react";
import { defaultsForType, type ApplicationInput, type ApplicationType } from "@thermis/shared";
import { Alert, AlertDescription } from "@/components/ui/alert";

export type AppForm = UseFormReturn<ApplicationInput>;

/** Fields validated per wizard step (react-hook-form `trigger` paths). */
export const STEP_FIELDS = {
  general: ["general"],
  oauth: ["oauth"],
  identityProviders: ["identityProviders"],
  token: ["token"],
  saml: ["saml"],
} as const;

export function emptyApplication(type: ApplicationType = "WEB"): ApplicationInput {
  const d = defaultsForType(type);
  return {
    general: { name: "", description: "", type, owner: "", businessDomain: "", environment: "DEVELOPMENT", logoUrl: "" },
    oauth: {
      tokenEndpointAuthMethod: d.tokenEndpointAuthMethod,
      jwksUri: "",
      grantTypes: d.grantTypes as ApplicationInput["oauth"]["grantTypes"],
      redirectUris: [],
      postLogoutRedirectUris: [],
      allowedCorsOrigins: [],
      scopes: d.scopes,
      audiences: [],
      requireConsent: true,
      requirePkce: d.requirePkce,
    },
    identityProviders: { providerIds: [] },
    token: { claims: [] },
  };
}

/** Merges server-side validation details into the form so they show next to fields. */
export function applyServerErrors(form: AppForm, details: { path: string; message: string }[]) {
  for (const d of details) {
    const path = d.path.replace(/\.(\d+)$/, "") as never;
    form.setError(path, {
      type: "server",
      message: d.path.match(/\.(\d+)$/) ? `${d.message} (item ${Number(d.path.split(".").pop()) + 1})` : d.message,
    });
  }
}

export const Hint = ({ children }: { children: React.ReactNode }) => (
  <Alert className="border-dashed bg-muted/30">
    <Info className="size-4" />
    <AlertDescription className="text-xs">{children}</AlertDescription>
  </Alert>
);
