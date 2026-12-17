import {
  Configuration,
  FetchError,
  JwkApi,
  MetadataApi,
  OAuth2Api,
  OidcApi,
  ResponseError,
  type IntrospectedOAuth2Token,
  type JsonPatch,
  type JsonWebKey,
  type OAuth2Client,
  type OAuth2ClientTokenLifespans,
  type OAuth2ConsentSession,
} from "@ory/hydra-client-fetch";
import { serviceFetch } from "@thermis/server-kit";
import { AppError } from "../lib/errors.js";

export type { OAuth2Client, OAuth2ClientTokenLifespans, JsonPatch, IntrospectedOAuth2Token, OAuth2ConsentSession };

/** Public parameters of a JSON Web Key. Private material never leaves this adapter. */
export type PublicJwk = Pick<JsonWebKey, "kid" | "kty" | "alg" | "use" | "crv" | "n" | "e" | "x" | "y">;

const PUBLIC_JWK_FIELDS = ["kid", "kty", "alg", "use", "crv", "n", "e", "x", "y"] as const;

export function toPublicJwk(key: JsonWebKey): PublicJwk {
  const out: Record<string, unknown> = {};
  for (const f of PUBLIC_JWK_FIELDS) if (key[f] !== undefined) out[f] = key[f];
  return out as PublicJwk;
}

export interface HydraDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
  end_session_endpoint: string;
  revocation_endpoint: string;
  /** Only present in the discovery document served by the OIDC gateway, never by Hydra itself. */
  introspection_endpoint?: string;
}

/**
 * The only module allowed to talk to Hydra's Admin API. Translates SDK errors into
 * AppErrors and guarantees that private key material is never returned to callers.
 */
export class HydraAdmin {
  private readonly oauth2: OAuth2Api;
  private readonly jwk: JwkApi;
  private readonly metadata: MetadataApi;
  private readonly oidcPublic: OidcApi;
  private discoveryCache: { at: number; value: HydraDiscovery } | null = null;

  private readonly fetch: typeof fetch;

  /** `timeoutMs`: every call gives up after this long (HYDRA_TIMEOUT_MS); the request id is sent along. */
  constructor(
    adminUrl: string,
    private readonly publicUrl: string,
    timeoutMs = 10_000,
  ) {
    this.fetch = serviceFetch({ timeoutMs });
    const admin = new Configuration({ basePath: adminUrl.replace(/\/$/, ""), fetchApi: this.fetch });
    this.oauth2 = new OAuth2Api(admin);
    this.jwk = new JwkApi(admin);
    this.metadata = new MetadataApi(admin);
    this.oidcPublic = new OidcApi(new Configuration({ basePath: publicUrl.replace(/\/$/, ""), fetchApi: this.fetch }));
  }

  // ───────────── clients ─────────────

  createClient(client: OAuth2Client): Promise<OAuth2Client> {
    return call("create OAuth2 client", () => this.oauth2.createOAuth2Client({ oAuth2Client: client }));
  }

  async getClient(id: string): Promise<OAuth2Client | null> {
    try {
      return await call("get OAuth2 client", () => this.oauth2.getOAuth2Client({ id }));
    } catch (err) {
      if (err instanceof AppError && err.status === 404) return null;
      throw err;
    }
  }

  /** Full replacement. Omitting client_secret keeps the existing secret. */
  replaceClient(id: string, client: OAuth2Client): Promise<OAuth2Client> {
    return call("update OAuth2 client", () => this.oauth2.setOAuth2Client({ id, oAuth2Client: client }));
  }

  patchClient(id: string, ops: JsonPatch[]): Promise<OAuth2Client> {
    return call("patch OAuth2 client", () => this.oauth2.patchOAuth2Client({ id, jsonPatch: ops }));
  }

  setLifespans(id: string, lifespans: OAuth2ClientTokenLifespans): Promise<OAuth2Client> {
    return call("set client token lifespans", () => this.oauth2.setOAuth2ClientLifespans({ id, oAuth2ClientTokenLifespans: lifespans }));
  }

  /** Idempotent: a missing client is not an error. */
  async deleteClient(id: string): Promise<void> {
    try {
      await call("delete OAuth2 client", () => this.oauth2.deleteOAuth2Client({ id }));
    } catch (err) {
      if (err instanceof AppError && err.status === 404) return;
      throw err;
    }
  }

  /** Iterates every client using Hydra's token pagination (Link header). */
  async listAllClients(): Promise<OAuth2Client[]> {
    const all: OAuth2Client[] = [];
    let pageToken: string | undefined;
    for (let i = 0; i < 1000; i++) {
      const raw = await call("list OAuth2 clients", () =>
        this.oauth2.listOAuth2ClientsRaw({ pageSize: 500, ...(pageToken ? { pageToken } : {}) }),
      );
      all.push(...(await raw.value()));
      pageToken = nextPageToken(raw.raw.headers.get("link"));
      if (!pageToken) break;
    }
    return all;
  }

  // ───────────── tokens & sessions ─────────────

  /** Deletes all access and refresh tokens issued to a client. */
  deleteClientTokens(clientId: string): Promise<void> {
    return call("delete client tokens", () => this.oauth2.deleteOAuth2Token({ clientId }));
  }

  revokeConsentSessions(params: { subject?: string; client?: string; all?: boolean }): Promise<void> {
    return call("revoke consent sessions", () => this.oauth2.revokeOAuth2ConsentSessions(params));
  }

  revokeLoginSessions(params: { subject?: string; sid?: string }): Promise<void> {
    return call("revoke login sessions", () => this.oauth2.revokeOAuth2LoginSessions(params));
  }

  listConsentSessions(subject: string): Promise<OAuth2ConsentSession[]> {
    return call("list consent sessions", () => this.oauth2.listOAuth2ConsentSessions({ subject, pageSize: 250 }));
  }

  introspect(token: string, scope?: string): Promise<IntrospectedOAuth2Token> {
    return call("introspect token", () => this.oauth2.introspectOAuth2Token({ token, ...(scope ? { scope } : {}) }));
  }

  // ───────────── keys ─────────────

  async getKeySet(set: string): Promise<PublicJwk[]> {
    try {
      const jwks = await call("get JSON web key set", () => this.jwk.getJsonWebKeySet({ set }));
      return (jwks.keys ?? []).map(toPublicJwk);
    } catch (err) {
      if (err instanceof AppError && err.status === 404) return [];
      throw err;
    }
  }

  /** Creates a new key in the set. Hydra signs with the most recently created key. */
  async createKey(set: string, alg: string): Promise<PublicJwk[]> {
    const kid = `thermis-${new Date()
      .toISOString()
      .replace(/[-:.TZ]/g, "")
      .slice(0, 14)}`;
    const jwks = await call("create JSON web key", () =>
      this.jwk.createJsonWebKeySet({ set, createJsonWebKeySet: { alg, kid, use: "sig" } }),
    );
    return (jwks.keys ?? []).map(toPublicJwk);
  }

  // ───────────── health & discovery ─────────────

  async version(): Promise<string | null> {
    try {
      return (await this.metadata.getVersion()).version ?? null;
    } catch {
      return null;
    }
  }

  async isReady(): Promise<boolean> {
    try {
      await this.metadata.isReady();
      return true;
    } catch {
      return false;
    }
  }

  async discovery(): Promise<HydraDiscovery> {
    if (this.discoveryCache && Date.now() - this.discoveryCache.at < 60_000) return this.discoveryCache.value;
    const value = (await call("fetch Hydra discovery", () => this.oidcPublic.discoverOidcConfiguration())) as unknown as HydraDiscovery;
    this.discoveryCache = { at: Date.now(), value };
    return value;
  }

  async publicJwks(): Promise<PublicJwk[]> {
    const res = await this.fetch(`${this.publicUrl.replace(/\/$/, "")}/.well-known/jwks.json`);
    if (!res.ok) throw AppError.upstream(`Hydra JWKS returned HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: JsonWebKey[] };
    return (body.keys ?? []).map(toPublicJwk);
  }
}

function nextPageToken(link: string | null): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(",")) {
    if (!/rel="?next"?/.test(part)) continue;
    const url = part.match(/<([^>]+)>/)?.[1];
    if (!url) continue;
    return new URL(url, "http://hydra").searchParams.get("page_token") ?? undefined;
  }
  return undefined;
}

async function call<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw await translate(what, err);
  }
}

async function translate(what: string, err: unknown): Promise<AppError> {
  if (err instanceof ResponseError) {
    const status = err.response.status;
    let message = `Hydra could not ${what}`;
    try {
      const body = (await err.response.json()) as { error?: string; error_description?: string; error_hint?: string };
      const detail = body.error_description || body.error_hint || body.error;
      if (detail) message = `${message}: ${detail}`;
    } catch {
      /* non-JSON body */
    }
    if (status === 404) return new AppError(404, "NOT_FOUND", message);
    if (status === 409) return new AppError(409, "CONFLICT", message);
    if (status === 400 || status === 422) return new AppError(422, "VALIDATION_FAILED", message, [{ path: "hydra", message }]);
    return new AppError(502, "UPSTREAM_ERROR", message);
  }
  if (err instanceof FetchError || (err instanceof TypeError && /fetch/i.test(err.message))) {
    return new AppError(503, "HYDRA_UNAVAILABLE", `Hydra is unreachable (${what})`);
  }
  if (err instanceof AppError) return err;
  return new AppError(502, "UPSTREAM_ERROR", `Hydra could not ${what}: ${(err as Error).message}`);
}
