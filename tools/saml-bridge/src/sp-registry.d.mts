// Types of sp-registry.mjs, so TypeScript code (the API's contract test) checks the data the bridge
// reads from GET /internal/v1/saml/service-providers against @thermis/shared's SamlServiceProviderConfig.
import type { SamlServiceProviderConfig } from "@thermis/shared";

export declare const NAMEID_FORMATS: Readonly<Record<SamlServiceProviderConfig["nameIdFormat"], string>>;

export interface BridgeServiceProvider {
  applicationId: string;
  name: string;
  clientId: string;
  entityId: string;
  /** Default ACS (from the API). */
  acs: string;
  /** Every HTTP-POST ACS of the metadata (as samlify reads it). */
  acsUrls: string[];
  sp: unknown;
  nameIdFormat: SamlServiceProviderConfig["nameIdFormat"];
  attributes: SamlServiceProviderConfig["attributes"];
  requireSignedAuthnRequests: boolean;
}

export declare function buildServiceProvider(entry: SamlServiceProviderConfig): BridgeServiceProvider;

export declare function createSpRegistry(options: {
  fetchList: () => Promise<SamlServiceProviderConfig[]>;
  refreshMs?: number;
  missRefreshMs?: number;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => number;
}): {
  get(entityId: string): Promise<BridgeServiceProvider | null>;
  ready(): Promise<boolean>;
  size(): number;
};

export declare function internalApiSource(options: {
  baseUrl: string;
  serviceToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): () => Promise<SamlServiceProviderConfig[]>;
