"use client";

import { AlertTriangle } from "lucide-react";
import type { OidcEndpoints } from "@thermis/shared";
import { CopyButton, KeyValue } from "@/components/common/page";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

export function SecretOnce({ clientId, clientSecret }: { clientId: string; clientSecret: string | null }) {
  return (
    <div className="grid gap-4">
      <KeyValue items={[{ label: "Client ID", value: clientId, copy: clientId, mono: true }]} />
      {clientSecret ? (
        <Alert className="border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
          <AlertTriangle className="size-4" />
          <AlertTitle>Copy the client secret now</AlertTitle>
          <AlertDescription className="grid gap-2">
            <span>It is shown only once. Thermis does not store it and Hydra keeps only a hash. Store it in your application&apos;s secret manager.</span>
            <div className="flex items-center gap-2 rounded-md border border-amber-300 bg-background px-3 py-2 dark:border-amber-800">
              <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{clientSecret}</code>
              <CopyButton value={clientSecret} label="Copy client secret" />
            </div>
          </AlertDescription>
        </Alert>
      ) : (
        <p className="text-sm text-muted-foreground">This client has no secret (public client or private_key_jwt authentication).</p>
      )}
    </div>
  );
}

export function EndpointList({ endpoints }: { endpoints: OidcEndpoints }) {
  return (
    <KeyValue
      items={[
        { label: "Issuer URL", value: endpoints.issuer, copy: endpoints.issuer, mono: true },
        { label: "OIDC discovery", value: endpoints.discoveryUrl, copy: endpoints.discoveryUrl, mono: true },
        { label: "Authorization endpoint", value: endpoints.authorizationEndpoint, copy: endpoints.authorizationEndpoint, mono: true },
        { label: "Token endpoint", value: endpoints.tokenEndpoint, copy: endpoints.tokenEndpoint, mono: true },
        { label: "UserInfo endpoint", value: endpoints.userinfoEndpoint, copy: endpoints.userinfoEndpoint, mono: true },
        { label: "JWKS URI", value: endpoints.jwksUri, copy: endpoints.jwksUri, mono: true },
        { label: "End session endpoint", value: endpoints.endSessionEndpoint, copy: endpoints.endSessionEndpoint, mono: true },
        { label: "Revocation endpoint", value: endpoints.revocationEndpoint, copy: endpoints.revocationEndpoint, mono: true },
      ]}
    />
  );
}
