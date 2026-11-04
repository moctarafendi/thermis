/**
 * Recursive sanitizer applied to everything that is persisted to audit logs or
 * configuration history, and used by the logger's serializers. Any key that looks
 * like secret material is replaced, regardless of nesting depth.
 */
const SENSITIVE_KEY =
  /(secret|password|passwd|token|assertion|private|credential|authorization|cookie|api[-_]?key|envelope|code_verifier|^d$|^p$|^q$|^dp$|^dq$|^qi$|^k$)/i;

/** Keys that contain "token" but are safe, non-secret configuration. */
const ALLOWED_KEYS = new Set([
  "tokenEndpoint",
  "token_endpoint",
  "tokenEndpointAuthMethod",
  "token_endpoint_auth_method",
  "tokenEndpointAuthSigningAlg",
  "token_endpoint_auth_signing_alg",
  "tokenPolicyId",
  "tokenPolicyName",
  "accessTokenTtl",
  "idTokenTtl",
  "refreshTokenTtl",
  "issueRefreshToken",
  "accessTokenStrategy",
  "access_token_strategy",
  "clientCredentialsTtl",
  "hasClientSecret",
  "token_endpoint_auth_methods_supported",
  "tokenEndpointAuthMethodsSupported",
  "authorization_code_grant_access_token_lifespan",
  "authorization_code_grant_id_token_lifespan",
  "authorization_code_grant_refresh_token_lifespan",
  "client_credentials_grant_access_token_lifespan",
  "refresh_token_grant_access_token_lifespan",
  "refresh_token_grant_id_token_lifespan",
  "refresh_token_grant_refresh_token_lifespan",
  "privateKeyJwt",
]);

export const REDACTED = "[REDACTED]";

export function isSensitiveKey(key: string): boolean {
  return !ALLOWED_KEYS.has(key) && SENSITIVE_KEY.test(key);
}

export function redact<T>(value: T, depth = 0): T {
  if (depth > 12) return REDACTED as T;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1)) as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      // Secret-looking keys: scalar values are blanked; objects (configuration sections such as
      // `token: {...}`) are walked so their own secret fields are still caught.
      const container = v !== null && typeof v === "object" && !(v instanceof Date);
      out[k] = isSensitiveKey(k) && !container ? REDACTED : redact(v, depth + 1);
    }
    return out as T;
  }
  if (typeof value === "string" && looksLikeJwt(value)) return REDACTED as T;
  return value;
}

function looksLikeJwt(s: string): boolean {
  return /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/.test(s);
}

/** Field-level diff of two sanitized snapshots for audit `details`. */
export function diff(before: unknown, after: unknown, prefix = ""): { path: string; from: unknown; to: unknown }[] {
  const changes: { path: string; from: unknown; to: unknown }[] = [];
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (isObj(before) && isObj(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      changes.push(...diff(before[key], after[key], prefix ? `${prefix}.${key}` : key));
    }
    return changes;
  }
  if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ path: prefix, from: before, to: after });
  return changes;
}
