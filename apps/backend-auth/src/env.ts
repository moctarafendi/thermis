import { z } from "zod";
import { basePathOf } from "./api/public-path.js";

/** Requests allowed per rate-limit window (per client address), and the window length in seconds. */
const limitMax = (fallback: number) => z.coerce.number().int().min(1).max(100_000).default(fallback);
const windowSeconds = (fallback: number) => z.coerce.number().int().min(1).max(86_400).default(fallback);

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  PORT: z.coerce.number().int().default(3001),
  HOST: z.string().default("0.0.0.0"),
  TRUST_PROXY: z.string().default("loopback"),
  /**
   * Public URL of this app (upstream IdP redirect URIs are derived from it). May carry a path
   * prefix when a reverse proxy publishes the app under one, e.g. https://host/auth: the proxy
   * strips it before forwarding, and every browser-facing URL gets it back (see public-path.ts).
   */
  PUBLIC_URL: z.string().url(),
  HYDRA_ADMIN_URL: z.string().url(),
  INTERNAL_API_URL: z.string().url(),
  INTERNAL_SERVICE_TOKEN: z.string().min(32),
  /** Calls to Hydra's admin API give up after this many ms. */
  HYDRA_TIMEOUT_MS: z.coerce.number().int().min(500).max(120_000).default(10_000),
  /** Calls to the management API's internal port give up after this many ms. */
  INTERNAL_API_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(5_000),
  /** Shared rate-limit counters for all replicas: redis[s]://[:password@]host:6379[/db] (Redis). Unset = per process. */
  RATE_LIMIT_STORE_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  /** Prometheus metrics on this port (GET /metrics), never routed publicly. Unset = off. */
  METRICS_PORT: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(0).max(65535).optional()),
  /** base64, 32 bytes: encrypts the short-lived federation transaction cookie. */
  COOKIE_SECRET: z.string().refine((v) => Buffer.from(v, "base64").length === 32, "COOKIE_SECRET must be 32 bytes, base64"),
  REMEMBER_LOGIN_SECONDS: z.coerce
    .number()
    .int()
    .default(8 * 3600),
  REMEMBER_CONSENT_SECONDS: z.coerce
    .number()
    .int()
    .default(30 * 86400),
  /**
   * How long a sign-in at an upstream provider (Entra ID, B2C ...) may take, from leaving this app to
   * coming back to /federation/callback. Keep it at or below Hydra's ttl.login_consent_request (30m):
   * the login challenge is dead after that anyway. The management API remembers it at most 1 hour.
   */
  FEDERATION_TRANSACTION_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
  /** How long a password reset at Azure AD B2C may take before the user must start signing in again. */
  PASSWORD_RESET_SECONDS: z.coerce.number().int().min(60).max(3600).default(1800),
  /** /Account/ChangePassword remembers the page to return to for this long (seconds). */
  CHANGE_PASSWORD_RETURN_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3600),

  /** Rate limits per client address. Users behind one NAT share an address: size them for the whole office. */
  /** Local-account password sign-in (POST /login/local). */
  LOCAL_LOGIN_RATE_LIMIT_MAX: limitMax(20),
  LOCAL_LOGIN_RATE_LIMIT_WINDOW_SECONDS: windowSeconds(900),
  /** E-mail-first page (POST /login/identify): every user passes it once per sign-in. */
  IDENTIFY_RATE_LIMIT_MAX: limitMax(30),
  IDENTIFY_RATE_LIMIT_WINDOW_SECONDS: windowSeconds(300),
  /** /api/PasswordHistory, called by Azure AD B2C (a few Microsoft addresses) on every password change. */
  PASSWORD_HISTORY_RATE_LIMIT_MAX: limitMax(300),
  PASSWORD_HISTORY_RATE_LIMIT_WINDOW_SECONDS: windowSeconds(60),
});

export type AuthEnv = z.infer<typeof schema> & { secureCookies: boolean; /** "" or e.g. "/auth" (no trailing slash). */ basePath: string };

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AuthEnv {
  const r = schema.safeParse(source);
  if (!r.success) throw new Error(`Invalid configuration:\n${r.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  return { ...r.data, secureCookies: r.data.PUBLIC_URL.startsWith("https://"), basePath: basePathOf(r.data.PUBLIC_URL) };
}
