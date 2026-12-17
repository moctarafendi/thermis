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
            <span>
              It is shown only once. Thermis does not store it and Hydra keeps only a hash. Store it in your application&apos;s secret
              manager.
            </span>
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
  const row = (label: string, value: string) => ({ label, value, copy: value, mono: true });
  const legacy = endpoints.legacy;
  return (
    <div className="space-y-6">
      <KeyValue
        items={[
          row("Issuer URL", endpoints.issuer),
          row("OIDC discovery", endpoints.discoveryUrl),
          row("Authorization endpoint", endpoints.authorizationEndpoint),
          row("Token endpoint", endpoints.tokenEndpoint),
          row("UserInfo endpoint", endpoints.userinfoEndpoint),
          row("JWKS URI", endpoints.jwksUri),
          row("End session endpoint", endpoints.endSessionEndpoint),
          row("Revocation endpoint", endpoints.revocationEndpoint),
          ...(endpoints.introspectionEndpoint ? [row("Introspection endpoint", endpoints.introspectionEndpoint)] : []),
        ]}
      />
      {legacy && (
        <div>
          {/* TEMPORARY: remove this block (and `legacy` in the DTO/API) once clients use /connect/*. */}
          <p className="mb-2 text-sm text-muted-foreground">
            Hydra-generated paths. Still work for now, but will be removed. Use the endpoints above.
          </p>
          <KeyValue
            items={[
              row("Authorization (legacy)", legacy.authorizationEndpoint),
              row("Token (legacy)", legacy.tokenEndpoint),
              row("UserInfo (legacy)", legacy.userinfoEndpoint),
              row("JWKS (legacy)", legacy.jwksUri),
              row("End session (legacy)", legacy.endSessionEndpoint),
              row("Revocation (legacy)", legacy.revocationEndpoint),
            ]}
          />
        </div>
      )}
    </div>
  );
}
