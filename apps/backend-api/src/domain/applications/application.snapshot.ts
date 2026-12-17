// Comparable "business" view of an application, used to describe what an update changed.
import { createHash } from "node:crypto";
import type { ApplicationData } from "@thermis/shared";
import type { Application, ConfigChange, ResolvedReferences } from "./application.js";

export interface BusinessSnapshot {
  name: string;
  description: string;
  owner: string;
  businessDomain: string;
  environment: string;
  identityProviders: string[];
  defaultProvider: string | null;
  unknownDomainProvider: string | null;
  claims: string[];
  tokenPolicyId: string | null;
  requirePkce: boolean;
  /** SAML applications: SP settings (metadata as a hash), so an update reports what changed. */
  saml?: {
    entityId: string;
    acsUrl: string;
    metadataSha256: string;
    nameIdFormat: string;
    attributes: string[];
    requireSignedAuthnRequests: boolean;
    signResponse: boolean;
  };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const attributeList = (value: unknown) =>
  (Array.isArray(value) ? (value as { name: string; claim: string }[]) : []).map((a) => `${a.name}=${a.claim}`).sort();

/** Snapshot of the application as currently stored. */
export function businessSnapshot(app: Application): BusinessSnapshot {
  return {
    name: app.name,
    description: app.description ?? "",
    owner: app.owner,
    businessDomain: app.businessDomain,
    environment: app.environment,
    identityProviders: app.identityProviders.map((p) => p.providerId).sort(),
    defaultProvider: app.identityProviders.find((p) => p.isDefault)?.providerId ?? null,
    unknownDomainProvider: app.identityProviders.find((p) => p.isUnknownDomainFallback)?.providerId ?? null,
    claims: app.claims.map((c) => `${c.claimName}=${c.source}:${c.value}@${c.target}`).sort(),
    tokenPolicyId: app.tokenPolicyId,
    requirePkce: app.requirePkce,
    ...(app.samlServiceProvider
      ? {
          saml: {
            entityId: app.samlServiceProvider.entityId,
            acsUrl: app.samlServiceProvider.acsUrl,
            metadataSha256: sha256(app.samlServiceProvider.metadataXml),
            nameIdFormat: app.samlServiceProvider.nameIdFormat,
            attributes: attributeList(app.samlServiceProvider.attributes),
            requireSignedAuthnRequests: app.samlServiceProvider.requireSignedAuthnRequests,
            signResponse: app.samlServiceProvider.signResponse,
          },
        }
      : {}),
  };
}

/** Snapshot of the application as it will be after saving `data`. */
export function businessSnapshotFromData(data: ApplicationData, refs: ResolvedReferences): BusinessSnapshot {
  return {
    name: data.general.name,
    description: data.general.description ?? "",
    owner: data.general.owner,
    businessDomain: data.general.businessDomain,
    environment: data.general.environment,
    identityProviders: [...refs.providerIds].sort(),
    defaultProvider: data.identityProviders.defaultProviderId ?? null,
    unknownDomainProvider: data.identityProviders.unknownDomainProviderId ?? null,
    claims: data.token.claims.map((c) => `${c.claimName}=${c.source}:${c.value}@${c.target}`).sort(),
    tokenPolicyId: refs.tokenPolicyId,
    requirePkce: data.oauth.requirePkce,
    ...(data.saml && refs.saml
      ? {
          saml: {
            entityId: refs.saml.entityId,
            acsUrl: refs.saml.acsUrl,
            metadataSha256: sha256(data.saml.metadataXml),
            nameIdFormat: data.saml.nameIdFormat,
            attributes: attributeList(data.saml.attributes),
            requireSignedAuthnRequests: data.saml.requireSignedAuthnRequests,
            signResponse: data.saml.signResponse,
          },
        }
      : {}),
  };
}

/** One-line summary for the configuration history, e.g. "Updated name, hydra.redirect_uris". */
export function summarizeChanges(changes: ConfigChange[]): string {
  if (changes.length === 0) return "No effective changes";
  const roots = [...new Set(changes.map((c) => c.path.split(".").slice(0, 2).join(".")))];
  return `Updated ${roots.slice(0, 6).join(", ")}${roots.length > 6 ? ` and ${roots.length - 6} more` : ""}`;
}

/** True when the changes affect how tokens are issued (lifetimes, token format or consent). */
export function changesAuthenticationConfig(changes: ConfigChange[]): boolean {
  return changes.some(
    (c) => c.path.startsWith("hydra.lifespans") || c.path === "hydra.access_token_strategy" || c.path === "hydra.skip_consent",
  );
}
