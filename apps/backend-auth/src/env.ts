import { z } from "zod";
import { basePathOf } from "./api/public-path.js";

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
  /** base64, 32 bytes: encrypts the short-lived federation transaction cookie. */
  COOKIE_SECRET: z.string().refine((v) => Buffer.from(v, "base64").length === 32, "COOKIE_SECRET must be 32 bytes, base64"),
  REMEMBER_LOGIN_SECONDS: z.coerce.number().int().default(8 * 3600),
  REMEMBER_CONSENT_SECONDS: z.coerce.number().int().default(30 * 86400),
});

export type AuthEnv = z.infer<typeof schema> & { secureCookies: boolean; /** "" or e.g. "/auth" (no trailing slash). */ basePath: string };

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AuthEnv {
  const r = schema.safeParse(source);
  if (!r.success) throw new Error(`Invalid configuration:\n${r.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  return { ...r.data, secureCookies: r.data.PUBLIC_URL.startsWith("https://"), basePath: basePathOf(r.data.PUBLIC_URL) };
}
