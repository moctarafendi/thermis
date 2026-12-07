import { createHash } from "node:crypto";
import { safeFetch, type SafeFetchOptions } from "@thermis/server-kit";
import type { Logger } from "pino";

/**
 * "Does this account exist?" check against a Microsoft directory through Microsoft Graph,
 * ported from the Duende login page (client-credentials token + `GET /users?$filter=...`).
 *
 * The check is a convenience, not a security control: Microsoft still authenticates the
 * user. Its purpose is to stop early with a clear message instead of bouncing the user to
 * a Microsoft page that cannot sign them in (or, for B2C, offers to sign them up).
 *
 * Requirements in the upstream tenant: the app registration that Thermis uses for the
 * provider needs the Microsoft Graph *application* permission `User.Read.All`, with admin
 * consent.
 */
export type LookupOutcome = "found" | "not_found" | "unavailable";

export interface DirectoryTarget {
  providerId: string;
  type: "ENTRA_ID" | "AZURE_AD_B2C" | "ENTRA_EXTERNAL_ID";
  clientId: string;
  clientSecret: string;
  /** Directory (tenant) GUID or verified domain used for the client-credentials token. */
  tenantId: string;
  cloudInstance: string;
  /** B2C / External ID: issuer of local-account identities, e.g. contoso.onmicrosoft.com */
  identityIssuer: string | null;
}

/** Graph host for each Microsoft cloud Thermis supports. */
const GRAPH_HOSTS: Record<string, string> = {
  "login.microsoftonline.com": "graph.microsoft.com",
  "login.microsoftonline.us": "graph.microsoft.us",
  "login.partner.microsoftonline.cn": "microsoftgraph.chinacloudapi.cn",
};

/** OData string literal: single quotes are doubled, so input cannot break out of the filter. */
export const odataString = (v: string) => `'${v.replace(/'/g, "''")}'`;

export function lookupRequest(t: DirectoryTarget, email: string): { tokenUrl: string; scope: string; usersUrl: string; hosts: string[] } {
  const loginHost = new URL(t.cloudInstance).hostname;
  const graphHost = GRAPH_HOSTS[loginHost] ?? "graph.microsoft.com";
  const e = odataString(email);
  // Workforce directory: members and guests both carry `mail` (Duende used `mail eq`);
  // userPrincipalName covers members whose mailbox attribute is empty.
  // B2C / External ID local accounts: the sign-in name lives in `identities`.
  const filter =
    t.type === "ENTRA_ID"
      ? `mail eq ${e} or userPrincipalName eq ${e}`
      : `identities/any(c:c/issuerAssignedId eq ${e} and c/issuer eq ${odataString(t.identityIssuer ?? "")})`;
  const usersUrl = `https://${graphHost}/v1.0/users?$filter=${encodeURIComponent(filter)}&$select=id&$top=1`;
  return {
    tokenUrl: `https://${loginHost}/${encodeURIComponent(t.tenantId)}/oauth2/v2.0/token`,
    scope: `https://${graphHost}/.default`,
    usersUrl,
    hosts: [loginHost, graphHost],
  };
}

/** Tokens are cached per credential set, so a rotated client secret takes effect at once. */
const cacheKey = (t: DirectoryTarget) => `${t.providerId}:${t.tenantId}:${t.clientId}:${createHash("sha256").update(t.clientSecret).digest("base64url").slice(0, 16)}`;

type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body?: string }, opts: SafeFetchOptions) => Promise<{ status: number; json(): Promise<unknown> }>;

export class DirectoryLookup {
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    private readonly logger: Logger,
    private readonly fetcher: Fetcher = (url, init, opts) => safeFetch(url, { ...init, redirect: "manual" }, opts),
  ) {}

  async userExists(t: DirectoryTarget, email: string): Promise<LookupOutcome> {
    const req = lookupRequest(t, email);
    const opts: SafeFetchOptions = { allowedHostSuffixes: req.hosts, timeoutMs: 5_000 };
    try {
      const token = await this.token(t, req, opts);
      const res = await this.fetcher(req.usersUrl, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" } }, opts);
      if (res.status === 401) this.tokens.delete(cacheKey(t));
      if (res.status !== 200) {
        // 403 almost always means User.Read.All was not granted / admin-consented.
        this.logger.warn({ providerId: t.providerId, status: res.status }, "directory lookup: Microsoft Graph refused the user query");
        return "unavailable";
      }
      const body = (await res.json()) as { value?: unknown[] };
      return Array.isArray(body.value) && body.value.length > 0 ? "found" : "not_found";
    } catch (err) {
      this.logger.warn({ providerId: t.providerId, err: (err as Error).message }, "directory lookup failed");
      return "unavailable";
    }
  }

  private async token(t: DirectoryTarget, req: ReturnType<typeof lookupRequest>, opts: SafeFetchOptions): Promise<string> {
    const key = cacheKey(t);
    const hit = this.tokens.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.token;
    const body = new URLSearchParams({ grant_type: "client_credentials", client_id: t.clientId, client_secret: t.clientSecret, scope: req.scope });
    const res = await this.fetcher(req.tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: body.toString() }, opts);
    const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (res.status !== 200 || !json.access_token) throw new Error(`token endpoint returned HTTP ${res.status}${json.error ? ` (${json.error})` : ""}`);
    // Refresh a minute early; never cache for longer than the token lives.
    const ttl = Math.max(0, ((json.expires_in ?? 3600) - 60) * 1000);
    this.tokens.set(key, { token: json.access_token, expiresAt: Date.now() + ttl });
    return json.access_token;
  }
}
