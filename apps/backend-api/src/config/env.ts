import { z } from "zod";

const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

/** http://localhost, http://127.0.0.1 or http://[::1]: a browser on the same machine (local Docker stack, load tests). */
export function isLoopbackUrl(url: string): boolean {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Requests allowed per rate-limit window, and the window length in seconds. */
const limitMax = (fallback: number) => z.coerce.number().int().min(1).max(100_000).default(fallback);
const windowSeconds = (fallback: number) => z.coerce.number().int().min(1).max(86_400).default(fallback);

/** Empty (as docker-compose passes an unset `${VAR:-}`) counts as not set. */
const emptyAsUnset = (v: unknown) => (v === "" ? undefined : v);
/** An optional URL; empty counts as not set. */
const optionalUrl = z.preprocess(emptyAsUnset, z.string().url().optional());
/** An optional non-empty string; empty counts as not set. */
const optionalString = z.preprocess(emptyAsUnset, z.string().min(1).optional());

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

    PORT: z.coerce.number().int().default(4000),
    HOST: z.string().default("0.0.0.0"),
    /** The internal listener (login app + Hydra token hook). Bind to a private interface. */
    INTERNAL_PORT: z.coerce.number().int().default(4001),
    INTERNAL_HOST: z.string().default("127.0.0.1"),
    TRUST_PROXY: z.string().default("loopback"),

    DATABASE_URL: z.string().url(),
    /** Postgres connections per API process (pool size). */
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    /** Longest wait for a database connection (full pool or slow Postgres); then the request fails. */
    DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(5_000),
    /** Postgres cancels any single statement running longer than this. */
    DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(15_000),

    HYDRA_ADMIN_URL: z.string().url().default("http://127.0.0.1:4445"),
    /** URL the API uses to reach Hydra's public port (may be cluster-internal). */
    HYDRA_PUBLIC_URL: z.string().url().default("http://localhost:4446"),
    /** Every call to Hydra gives up after this many ms (a hung Hydra must not hold admin requests). */
    HYDRA_TIMEOUT_MS: z.coerce.number().int().min(500).max(120_000).default(10_000),
    /** Prometheus metrics on this port (GET /metrics), never routed publicly. Unset = off. */
    METRICS_PORT: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(0).max(65535).optional()),

    /** Comma-separated `keyId:base64(32 bytes)` list. The first key encrypts; all decrypt. */
    THERMIS_ENCRYPTION_KEYS: z.string().min(10),
    /** Bearer token the login/consent app presents to the internal API. */
    INTERNAL_SERVICE_TOKEN: z.string().min(32),
    /** API key Hydra sends with token hook calls (X-Thermis-Hook-Key). */
    TOKEN_HOOK_KEY: z.string().min(32),

    /** Browser origin of the admin portal. The portal proxies /api to this service. */
    PORTAL_ORIGIN: z.string().url().default("http://localhost:3000"),
    /** Public URL of the login/consent app (used to display upstream IdP callback URLs). */
    AUTH_APP_PUBLIC_URL: z.string().url().default("http://localhost:3001"),

    ADMIN_PORTAL_CLIENT_ID: z.string().default("thermis-admin-portal"),
    ADMIN_PORTAL_CLIENT_SECRET: z.string().min(32),

    SESSION_COOKIE_NAME: z.string().default("thermis_session"),
    SESSION_TTL_MINUTES: z.coerce
      .number()
      .int()
      .min(5)
      .max(24 * 60)
      .default(480),
    SESSION_IDLE_MINUTES: z.coerce
      .number()
      .int()
      .min(5)
      .max(24 * 60)
      .default(60),
    COOKIE_SECURE: bool.optional(),

    /** Development only: allow http://localhost discovery URLs (e.g. a local mock IdP). */
    ALLOW_INSECURE_DISCOVERY: bool.default(false),
    /** Optional comma-separated host suffix allow-list for Generic OIDC discovery. */
    DISCOVERY_HOST_ALLOWLIST: z.string().default(""),

    /**
     * /api/PasswordHistory (Duende parity). PASSWORD_HISTORY_API_SECRET = Duende `SecretKey`: callers
     * send a System.Web.Helpers.Crypto hash of it as `ApiKey`. Unset = the endpoint rejects every call.
     * PASSWORD_HISTORY_PEPPER = Duende `Salted` (must be identical for migrated rows to verify).
     * PASSWORD_HISTORY_LIMIT = Duende `PasswordHistoryLimit`.
     */
    PASSWORD_HISTORY_API_SECRET: optionalString,
    PASSWORD_HISTORY_PEPPER: z.string().default(""),
    PASSWORD_HISTORY_LIMIT: z.coerce.number().int().min(1).max(100).default(3),
    /** Months until a recorded password's expiredDate (Duende: 2). Stored only; nothing enforces it. */
    PASSWORD_HISTORY_VALID_MONTHS: z.coerce.number().int().min(1).max(120).default(2),

    /** Local accounts: this many wrong passwords in a row lock the account for LOCKOUT_MINUTES. */
    LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(5),
    LOCAL_ACCOUNT_LOCKOUT_MINUTES: z.coerce
      .number()
      .int()
      .min(1)
      .max(24 * 60)
      .default(15),

    /** Local accounts: "required" = a second factor (TOTP) is demanded at every sign-in; "off" = password only. */
    LOCAL_ACCOUNT_MFA: z.enum(["required", "off"]).default("required"),

    /** An administrator has this long to finish signing in to the portal (seconds; Hydra's own limit is 30 minutes). */
    ADMIN_LOGIN_TRANSACTION_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
    /** Drift between Thermis and Hydra is checked this often (minutes). */
    RECONCILIATION_INTERVAL_MINUTES: z.coerce
      .number()
      .int()
      .min(1)
      .max(24 * 60)
      .default(10),
    /** A Microsoft Graph user lookup (e-mail-first sign-in with user lookup on) gives up after this long (ms). */
    DIRECTORY_LOOKUP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(5_000),

    /**
     * SAML bridge (tools/saml-bridge), needed to register SAML applications. PUBLIC_URL: its public
     * base = the issuer host (entityID <url>/saml/metadata, callback <url>/saml/oidc-callback).
     * JWKS_URI: where Hydra fetches the bridge's client-authentication keys (cluster-internal is fine,
     * e.g. http://saml-bridge:4600/saml/jwks).
     */
    SAML_BRIDGE_PUBLIC_URL: optionalUrl,
    SAML_BRIDGE_JWKS_URI: optionalUrl,

    /** Shared rate-limit counters for all replicas: redis[s]://[:password@]host:6379[/db] (Redis). Unset = per process. */
    RATE_LIMIT_STORE_URL: optionalUrl,
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().default(300),
    /** Stricter limits per administrator (or client address) on top of RATE_LIMIT_MAX: */
    /** sign-in, callback and sign-out of the admin portal (per client address), */
    ADMIN_AUTH_RATE_LIMIT_MAX: limitMax(30),
    ADMIN_AUTH_RATE_LIMIT_WINDOW_SECONDS: windowSeconds(60),
    /** signing keys, token revocation and session actions (Security pages), */
    SENSITIVE_RATE_LIMIT_MAX: limitMax(30),
    SENSITIVE_RATE_LIMIT_WINDOW_SECONDS: windowSeconds(60),
    /** identity provider actions that call the provider over the network (discovery, test, health check). */
    PROVIDER_CHECK_RATE_LIMIT_MAX: limitMax(20),
    PROVIDER_CHECK_RATE_LIMIT_WINDOW_SECONDS: windowSeconds(60),

    /**
     * The OIDC gateway's shared token cache (TOKEN_CACHE=store): the same Redis URL and key secret as
     * the gateway's CACHE_STORE_URL / CACHE_KEY_SECRET. Revoking a subject's sessions or an
     * application's tokens then writes a revocation marker, so the gateway stops serving cached
     * answers for them within a second instead of its cache TTL. Unset = no markers.
     */
    TOKEN_CACHE_STORE_URL: optionalUrl,
    TOKEN_CACHE_KEY_SECRET: optionalString,

    /**
     * Daily cleanup of rows past their retention period (src/domain/retention). SHORT_DAYS applies
     * to the fast-growing AuthEvent, LONG_DAYS to AuditLog, ConfigurationHistory (the newest
     * version of every entity always stays), TokenIssuanceStat, ProviderHealthCheck and AdminSession.
     */
    DATA_RETENTION_ENABLED: bool.default(true),
    DATA_RETENTION_SHORT_DAYS: z.coerce.number().int().min(30).max(3650).default(180),
    DATA_RETENTION_LONG_DAYS: z.coerce.number().int().min(30).max(3650).default(365),
  })
  .superRefine((e, ctx) => {
    if (e.TOKEN_CACHE_STORE_URL && (e.TOKEN_CACHE_KEY_SECRET ?? "").length < 16) {
      ctx.addIssue({
        code: "custom",
        path: ["TOKEN_CACHE_KEY_SECRET"],
        message: "Required with TOKEN_CACHE_STORE_URL: the gateway's CACHE_KEY_SECRET (at least 16 characters)",
      });
    }
    if (e.NODE_ENV === "production") {
      if (e.ALLOW_INSECURE_DISCOVERY) {
        ctx.addIssue({ code: "custom", path: ["ALLOW_INSECURE_DISCOVERY"], message: "Not allowed in production" });
      }
      // Every server (dev, staging, production) serves the portal over https; plain http is only
      // accepted for a browser on the same machine (local Docker stack, load tests).
      if (!e.PORTAL_ORIGIN.startsWith("https://") && !isLoopbackUrl(e.PORTAL_ORIGIN)) {
        ctx.addIssue({ code: "custom", path: ["PORTAL_ORIGIN"], message: "Must be https in production (http only for localhost)" });
      }
    }
  });

export type Env = z.infer<typeof schema> & { COOKIE_SECURE: boolean };

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
  }
  const env = parsed.data;
  return {
    ...env,
    COOKIE_SECURE: env.COOKIE_SECURE ?? env.NODE_ENV === "production",
  };
}
